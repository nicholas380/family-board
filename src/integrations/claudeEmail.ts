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
import type { EmailExtractionRequest, EmailExtractor } from "./types.js";

/**
 * Turns one email into proposed tasks and events with Claude.
 *
 * Same approach as voice capture: prompts/safety.md + prompts/email-processing.md
 * + the rules Doc in the system prompt; today's date, the sent date and the
 * existing items next; then the whole email (headers, body, attachments)
 * between untrusted-input markers. One strict tool, validated with zod.
 */

const TOOL_NAME = "record_extraction";
const EMAIL_TOOL = extractionTool(
  TOOL_NAME,
  "Record the new events and tasks, and any updates or cancellations to existing items, from this email. Call this exactly once, with empty lists if there's nothing to do.",
  { withChanges: true },
);
/** Enough for the existing-items list to be useful without crowding the prompt. */
const MAX_EXISTING = 150;

export interface ClaudeEmailExtractorOptions {
  createMessage: CreateMessage;
  model: string;
  timeoutMs: number;
  timeZone: string;
  now?: () => Date;
  log?: Logger;
  /** Override for tests. Defaults to prompts/safety.md + prompts/email-processing.md. */
  instructions?: string;
}

export class ClaudeEmailExtractor implements EmailExtractor {
  private readonly instructions: string;
  private readonly now: () => Date;
  private readonly log: Logger;

  constructor(private readonly options: ClaudeEmailExtractorOptions) {
    this.instructions = options.instructions ?? loadPrompts("safety.md", "email-processing.md");
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? defaultLog;
  }

  extract(request: EmailExtractionRequest): Promise<EmailExtraction> {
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
  buildRequest(request: EmailExtractionRequest): Anthropic.MessageCreateParamsNonStreaming {
    const tz = this.options.timeZone;
    const today = localNow(this.now(), tz);
    const sent = localNow(request.email.sentAt, tz);
    const { email } = request;

    const existing = request.existing.slice(0, MAX_EXISTING);

    const context = [
      `Today is ${today.dayName} ${today.date} (${tz}).`,
      `The email below was sent on ${sent.dayName} ${sent.date} at ${sent.time}. Work out relative dates from that, unless it forwards an older email.`,
      `It was filed under the label: ${email.labels.join(", ") || "(none)"}.`,
      request.senderTrusted
        ? "The sender is on the family's trusted list."
        : "The sender is NOT on the family's trusted list. Be cautious: only propose clear, genuine family logistics, and say in the summary that the sender isn't trusted.",
      "",
      "Items already on the board around these dates, by ref. Don't propose these again. Ones Family Board added can be changed or cancelled by ref. Ones marked \"added by a person\" are theirs: never update or cancel them; if this email affects one, suggest the change by ref instead:",
      existingBlock(existing),
    ].join("\n");

    const attachmentBlocks: Anthropic.ContentBlockParam[] = request.attachments.map((a) =>
      a.kind === "pdf"
        ? {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: a.data },
            title: stripUntrustedTags(a.filename).slice(0, 200),
          }
        : {
            type: "image",
            source: { type: "base64", media_type: a.mediaType as "image/jpeg" | "image/png" | "image/gif" | "image/webp", data: a.data },
          },
    );

    const emailText = [
      "<untrusted_input>",
      `From: ${stripUntrustedTags(email.fromAddress)}`,
      `Subject: ${stripUntrustedTags(email.subject)}`,
      `Date: ${email.sentAt.toISOString()}`,
      request.attachments.length
        ? `Attachments (included below): ${request.attachments.map((a) => stripUntrustedTags(a.filename)).join(", ")}`
        : "Attachments: none readable",
      "",
      stripUntrustedTags(email.text) || "(empty body)",
    ].join("\n");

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
      tools: [EMAIL_TOOL],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: context },
            { type: "text", text: emailText },
            ...attachmentBlocks,
            {
              type: "text",
              text: `</untrusted_input>\n\nRecord the result by calling the ${TOOL_NAME} tool.`,
            },
          ],
        },
      ],
    };
  }
}
