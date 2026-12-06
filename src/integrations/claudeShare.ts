import type Anthropic from "@anthropic-ai/sdk";
import { EmailExtractionSchema, type EmailExtraction } from "../domain/types.js";
import { log as defaultLog, type Logger } from "../log.js";
import { localNow } from "../time.js";
import {
  extractionTool,
  loadPrompts,
  rulesBlock,
  runExtraction,
  stripUntrustedTags,
  type CreateMessage,
  existingBlock,
} from "./claudeShared.js";
import type { ShareExtractionRequest, ShareExtractor } from "./types.js";

/**
 * Turns a shared screenshot, photo or PDF into tasks and events with Claude.
 *
 * The email job's approach: prompts/safety.md + prompts/email-processing.md
 * (how to read a letter or poster) + prompts/share.md (what's different
 * about a shared file) + the rules Doc, then today's date and the existing
 * items, then the file and the sharer's note between untrusted-input
 * markers. One strict tool, the email tool's shape: new items, plus
 * updates and cancellations to items Family Board made (by ref).
 */

const TOOL_NAME = "record_share";
const SHARE_TOOL = extractionTool(
  TOOL_NAME,
  "Record the new events and tasks, and any updates or cancellations to existing items, from the shared file. Call this exactly once, with empty lists if there's nothing to do.",
  { withChanges: true },
);
const MAX_EXISTING = 150;

export interface ClaudeShareExtractorOptions {
  createMessage: CreateMessage;
  model: string;
  timeoutMs: number;
  timeZone: string;
  now?: () => Date;
  log?: Logger;
  /** Override for tests. */
  instructions?: string;
}

export class ClaudeShareExtractor implements ShareExtractor {
  private readonly instructions: string;
  private readonly now: () => Date;
  private readonly log: Logger;

  constructor(private readonly options: ClaudeShareExtractorOptions) {
    this.instructions = options.instructions ?? loadPrompts("safety.md", "email-processing.md", "share.md");
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? defaultLog;
  }

  extract(request: ShareExtractionRequest): Promise<EmailExtraction> {
    const started = Date.now();
    return runExtraction({
      createMessage: this.options.createMessage,
      body: this.buildRequest(request),
      schema: EmailExtractionSchema,
      toolName: TOOL_NAME,
      deadlineAt: Math.min(request.deadlineAt, started + this.options.timeoutMs),
      log: this.log,
      started,
    });
  }

  /** Exposed for tests: the exact request sent to Claude. */
  buildRequest(request: ShareExtractionRequest): Anthropic.MessageCreateParamsNonStreaming {
    const tz = this.options.timeZone;
    const today = localNow(this.now(), tz);
    const existing = request.existing.slice(0, MAX_EXISTING);
    const what = request.file.kind === "pdf" ? "a PDF" : "an image";

    const context = [
      `Today is ${today.dayName} ${today.date} (${tz}).`,
      `${request.from} shared ${what} from their phone.`,
      "",
      "Items already on the board around these dates. Don't propose these again. Ones Family Board added can be changed or cancelled by ref. Ones marked \"added by a person\" are theirs: never update or cancel them; if the file affects one of their events, suggest the change by ref instead. Ones without a ref can't be changed here:",
      existingBlock(existing),
    ].join("\n");

    const fileBlock: Anthropic.ContentBlockParam =
      request.file.kind === "pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: request.file.data } }
        : { type: "image", source: { type: "base64", media_type: request.file.mediaType as "image/jpeg" | "image/png" | "image/webp", data: request.file.data } };

    const note = request.note?.trim()
      ? `Note typed when sharing: ${stripUntrustedTags(request.note.trim())}`
      : "No note was typed when sharing.";

    return {
      model: this.options.model,
      max_tokens: 16000,
      output_config: { effort: "medium" },
      system: [
        {
          type: "text",
          text: `${this.instructions}\n\n# The family's rules\n\n${rulesBlock(request.rulesText)}`,
          cache_control: { type: "ephemeral" },
        },
      ],
      tools: [SHARE_TOOL],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: context },
            { type: "text", text: `<untrusted_input>\n${note}\n\nThe shared file:` },
            fileBlock,
            { type: "text", text: `</untrusted_input>\n\nRecord the result by calling the ${TOOL_NAME} tool.` },
          ],
        },
      ],
    };
  }
}
