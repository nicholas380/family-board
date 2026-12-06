import type Anthropic from "@anthropic-ai/sdk";
import { QuickCheckAnswerSchema, type QuickCheckAnswer, type QuickHeard } from "../domain/types.js";
import { log as defaultLog, type Logger } from "../log.js";
import { localNow } from "../time.js";
import { loadPrompts, runExtraction, stripUntrustedTags, type CreateMessage } from "./claudeShared.js";
import type { QuickCheck } from "./types.js";

/**
 * The quick check on an Alexa request (#143): a small, fast call that lists
 * what the words ask to add and where each thing goes, so Alexa can say
 * "I'll add swimming on Saturday to the calendar, OK?" while the full
 * capture finishes in the background.
 *
 * It runs alongside the full capture and is used only if that is slow. It
 * gets no rules Doc and writes nothing: the answer is only spoken back. The
 * prompt is safety.md and quick-check.md, today's date in London, then the
 * words, marked as untrusted.
 *
 * Logged on success: `claude.quick_checked` with counts and timings, never
 * what was said or heard.
 */

export const QUICK_CHECK_TOOL = "record_heard";

/** 1 union-type parameter: well inside the strict-schema limits (test/claudeLimits.test.ts). */
export const QUICK_CHECK_TOOL_DEF: Anthropic.Tool = {
  name: QUICK_CHECK_TOOL,
  description: "Record what the request asks to add. Call this exactly once.",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["items"],
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["what", "kind", "date", "lastDate"],
          properties: {
            what: { type: "string", description: "A few words naming it, with no date or time" },
            kind: { type: "string", enum: ["event", "shopping", "task"] },
            date: { type: ["string", "null"], description: "YYYY-MM-DD, or null if no day is said or meant" },
            lastDate: { type: "string", description: 'Events over several days: the last day, YYYY-MM-DD; otherwise ""' },
          },
        },
      },
    },
  },
};

export interface ClaudeQuickCheckOptions {
  createMessage: CreateMessage;
  /** The voice model (CLAUDE_MODEL): fast, and the answer is a few dozen tokens. */
  model: string;
  timeZone: string;
  now?: () => Date;
  log?: Logger;
  /** Override for tests. Defaults to prompts/safety.md + prompts/quick-check.md. */
  instructions?: string;
}

/** Haiku models: thinking can be turned off and the tool forced. */
function fastModel(model: string): boolean {
  return model.startsWith("claude-haiku-");
}

export class ClaudeQuickCheck implements QuickCheck {
  private readonly instructions: string;
  private readonly now: () => Date;
  private readonly log: Logger;

  constructor(private readonly options: ClaudeQuickCheckOptions) {
    this.instructions = options.instructions ?? loadPrompts("safety.md", "quick-check.md");
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? defaultLog;
  }

  async check(request: { text: string; deadlineAt: number }): Promise<QuickHeard[]> {
    const answer = await runExtraction<QuickCheckAnswer>({
      createMessage: this.options.createMessage,
      body: this.buildRequest(request.text),
      schema: QuickCheckAnswerSchema,
      toolName: QUICK_CHECK_TOOL,
      deadlineAt: request.deadlineAt,
      log: this.log,
      logEvent: "claude.quick_checked",
      logFields: (a) => ({ items: a.items.length, events: a.items.filter((i) => i.kind === "event").length }),
    });
    return answer.items;
  }

  /** Exposed for tests: the exact request sent to Claude. */
  buildRequest(text: string): Anthropic.MessageCreateParamsNonStreaming {
    const today = localNow(this.now(), this.options.timeZone);
    return {
      model: this.options.model,
      max_tokens: 400,
      output_config: { effort: "low" },
      // A short list needs no thinking, and thinking is most of the wait (about 1 to 3 s
      // measured with it on). Haiku allows it off, and the tool forced, at low effort;
      // other models 400 on one or both, so they keep the defaults.
      ...(fastModel(this.options.model)
        ? { thinking: { type: "disabled" as const }, tool_choice: { type: "tool" as const, name: QUICK_CHECK_TOOL } }
        : {}),
      system: [{ type: "text", text: this.instructions, cache_control: { type: "ephemeral" } }],
      tools: [QUICK_CHECK_TOOL_DEF],
      messages: [
        {
          role: "user",
          content: [
            `Today is ${today.dayName} ${today.date} (${this.options.timeZone}).`,
            "",
            "What was said to Alexa:",
            "<untrusted_input>",
            stripUntrustedTags(text),
            "</untrusted_input>",
            "",
            `Record the result by calling the ${QUICK_CHECK_TOOL} tool.`,
          ].join("\n"),
        },
      ],
    };
  }
}
