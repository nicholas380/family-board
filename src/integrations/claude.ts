import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { CaptureExtractionSchema, type CaptureExtraction, type Source } from "../domain/types.js";
import { log as defaultLog, type Logger } from "../log.js";
import { localNow } from "../time.js";
import {
  existingBlock,
  extractionTool,
  loadPrompts,
  rulesBlock,
  runExtraction,
  stripUntrustedTags,
  type CreateMessage,
} from "./claudeShared.js";
import type { ExtractionRequest, Extractor, RulesSource } from "./types.js";

export { anthropicCreateMessage, type CreateMessage } from "./claudeShared.js";

/**
 * Turns a voice command into proposed tasks and events with Claude.
 *
 * The prompt is built in the order prompts/README.md describes: safety rules,
 * the capture instructions, the family's rules Doc, today's date in London,
 * then the input itself, marked as untrusted. Claude answers by calling one
 * tool, whose input is checked against CaptureExtractionSchema before use.
 *
 * From the wall board (#80), the request also lists the items the words may
 * be changing (events and open tasks in the next few weeks, by ref), and the
 * tool can return a change to one of them. Still one call per request.
 */

const TOOL_NAME = "record_capture";
const CAPTURE_TOOL = extractionTool(
  TOOL_NAME,
  "Record the tasks and events found in the family member's request. Call this exactly once.",
);
/** The board's tool: the same, plus a change to a listed item, and whether a delete was asked for. */
const BOARD_CAPTURE_TOOL = extractionTool(
  TOOL_NAME,
  "Record the tasks and events to add, and any change to an item listed on the board. Call this exactly once.",
  { withBoardChanges: true },
);

/** The Calendar and Tasks tabs' add boxes (#144): one list each, and no changes. */
const ONLY_TOOLS = {
  event: extractionTool(TOOL_NAME, "Record the events found in what the family member typed or said. Call this exactly once.", { only: "events" }),
  task: extractionTool(TOOL_NAME, "Record the tasks found in what the family member typed or said. Call this exactly once.", { only: "tasks" }),
};
const ONLY_LINES = {
  event: "This was typed or said into the Calendar tab's add box, so record events only (see \"The Calendar and Tasks tabs\").",
  task: "This was typed or said into the Tasks tab's add box, so record tasks only (see \"The Calendar and Tasks tabs\").",
};
/** The tool for one tab leaves the other list out; the rest of the code always sees both. */
const OnlySchema = z.preprocess(
  (v) => (v && typeof v === "object" ? { events: [], tasks: [], ...(v as object) } : v),
  CaptureExtractionSchema,
);

const SPEAKER_SOURCE: Partial<Record<Source, string>> = { siri: "Siri", alexa: "Alexa", board: "the board", chat: "ChatGPT" };

/**
 * Room for Claude's answer. A ChatGPT brain dump (#183) can hold a week's
 * worth of items, and an answer cut short is lost entirely.
 */
const MAX_TOKENS = 4096;
const CHAT_MAX_TOKENS = 16000;

export interface ClaudeExtractorOptions {
  createMessage: CreateMessage;
  rules: RulesSource;
  model: string;
  /**
   * Hard limit for the whole extraction: the rules Doc read and both Claude
   * attempts. The clock starts before the rules are read. A request's own
   * `deadlineAt` wins if it's sooner.
   */
  timeoutMs: number;
  /** A longer hard limit for some sources (ChatGPT's background finish, #183). */
  timeoutMsBySource?: Partial<Record<Source, number>>;
  timeZone: string;
  now?: () => Date;
  log?: Logger;
  /** Override for tests. Defaults to prompts/safety.md + prompts/capture.md. */
  instructions?: string;
}

/** The rules read never takes more than this, leaving the rest for Claude. */
const RULES_SHARE_MS = 1500;

export class ClaudeExtractor implements Extractor {
  private readonly instructions: string;
  private readonly now: () => Date;
  private readonly log: Logger;

  constructor(private readonly options: ClaudeExtractorOptions) {
    this.instructions =
      options.instructions ?? loadPrompts("safety.md", "capture.md");
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? defaultLog;
  }

  async extract(request: ExtractionRequest): Promise<CaptureExtraction> {
    const started = Date.now();
    const timeoutMs = this.options.timeoutMsBySource?.[request.source] ?? this.options.timeoutMs;
    const deadlineAt = Math.min(request.deadlineAt ?? Infinity, started + timeoutMs);

    // Alexa can't spare the second a live read of the Doc takes, so it uses the copy already read.
    const rules = await this.options.rules.read({
      timeoutMs: Math.min(RULES_SHARE_MS, deadlineAt - Date.now()),
      preferCopy: request.source === "alexa",
    });
    return runExtraction({
      createMessage: this.options.createMessage,
      body: this.buildRequest(request, rules.text),
      schema: request.only ? (OnlySchema as unknown as z.ZodType<CaptureExtraction>) : CaptureExtractionSchema,
      toolName: TOOL_NAME,
      deadlineAt,
      log: this.log,
      started,
    });
  }

  /** Exposed for tests: the exact request sent to Claude. */
  buildRequest(request: ExtractionRequest, rulesText: string): Anthropic.MessageCreateParamsNonStreaming {
    const today = localNow(this.now(), this.options.timeZone);
    const rules = rulesBlock(rulesText);
    const via = SPEAKER_SOURCE[request.source] ?? request.source;
    const text = stripUntrustedTags(request.text);
    const only = request.only;
    const board = request.source === "board" && !only;
    // In the user turn, after the date, so the system prompt stays the same and cacheable.
    const listed = only
      ? [ONLY_LINES[only], ""]
      : board
      ? [
          "",
          "Items on the board that the words may be changing (events and open tasks in the next few weeks):",
          existingBlock(request.candidates ?? []),
          "",
          "What was said or typed:",
        ]
      : [""];

    return {
      model: this.options.model,
      max_tokens: request.source === "chat" ? CHAT_MAX_TOKENS : MAX_TOKENS,
      // Low effort keeps replies fast enough for Alexa's 8-second limit.
      output_config: { effort: "low" },
      // Stable content first, so it can be cached; the date and input go last.
      system: [
        {
          type: "text",
          text: `${this.instructions}\n\n# The family's rules\n\n${rules}`,
          cache_control: { type: "ephemeral" },
        },
      ],
      tools: [only ? ONLY_TOOLS[only] : board ? BOARD_CAPTURE_TOOL : CAPTURE_TOOL],
      messages: [
        {
          role: "user",
          content: [
            `Today is ${today.dayName} ${today.date}, and the time is ${today.time} (${this.options.timeZone}).`,
            `This was ${request.source === "chat" ? "sent" : "said"} by ${request.from}, via ${via}.`,
            ...listed,
            "<untrusted_input>",
            text,
            "</untrusted_input>",
            "",
            `Record the result by calling the ${TOOL_NAME} tool.`,
          ].join("\n"),
        },
      ],
    };
  }
}
