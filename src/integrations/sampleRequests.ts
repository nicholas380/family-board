import type Anthropic from "@anthropic-ai/sdk";
import { memoryLogger } from "../log.js";
import { ClaudeExtractor } from "./claude.js";
import { ClaudeBoardChange } from "./claudeBoardChange.js";
import { ClaudeEmailExtractor } from "./claudeEmail.js";
import { ClaudeQuickCheck } from "./claudeQuickCheck.js";
import { ClaudeShareExtractor } from "./claudeShare.js";
import type { EmailAttachmentForClaude, RulesSource } from "./types.js";

/**
 * The real request each extractor sends, built from made-up input only (no
 * family details). Used by claudeLimits.test.ts to count the strict schemas,
 * and by `npm run check-claude-schemas` to send them to the live API, which
 * enforces limits a count can't see.
 */

/** A 1x1 PNG. */
export const SAMPLE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** A one-page PDF with a line of made-up text, built with a correct xref table. */
export function samplePdf(): string {
  const stream = "BT /F1 12 Tf 20 100 Td (Made-up test letter. Nothing to add.) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1").toString("base64");
}

const rules: RulesSource = { read: async () => ({ text: "", fromFallback: false, fetchedAt: new Date() }) };

/**
 * `instructions` replaces the prompt files (the count test passes a stub);
 * leave it out to send the real prompts.
 */
export function sampleRequests(
  options: { model?: string; instructions?: string } = {},
): Record<string, () => Anthropic.MessageCreateParamsNonStreaming> {
  const common = {
    createMessage: async (): Promise<never> => {
      throw new Error("sample requests are built, not sent");
    },
    timeZone: "Europe/London",
    log: memoryLogger(),
    model: options.model ?? "m",
    timeoutMs: 1,
    ...(options.instructions !== undefined ? { instructions: options.instructions } : {}),
  };
  const pdf: EmailAttachmentForClaude = { kind: "pdf", mediaType: "application/pdf", data: samplePdf(), filename: "letter.pdf" };
  const emailRequest = (attachments: EmailAttachmentForClaude[]) =>
    new ClaudeEmailExtractor(common).buildRequest({
      email: {
        id: "msg-1",
        subject: "Club news",
        fromAddress: "office@example.org",
        sentAt: new Date("2026-11-20T08:30:00Z"),
        labels: ["Family Inbox/Club"],
        text: "Practice moves to Thursday 4pm from next week.",
        attachments: [],
      },
      attachments,
      senderTrusted: true,
      rulesText: "",
      existing: [
        { ref: "E1", kind: "event", title: "Practice", date: "2026-11-26", time: "16:00" },
        { ref: "E2", kind: "event", title: "Club social", date: "2026-11-28", time: "18:00", theirs: true },
      ],
      deadlineAt: 0,
    });
  return {
    "voice (Siri)": () =>
      new ClaudeExtractor({ ...common, rules }).buildRequest({ text: "dry cleaning", from: "Parent", source: "siri" }, ""),
    Alexa: () => new ClaudeExtractor({ ...common, rules }).buildRequest({ text: "dry cleaning", from: "Parent", source: "alexa" }, ""),
    "ChatGPT brain dump (#183)": () =>
      new ClaudeExtractor({ ...common, rules }).buildRequest(
        {
          text: [
            "Right, this week: swimming Saturday at 10, and the car needs its MOT before the 15th.",
            "We're out of milk and bread.",
            "Pasted from school: 'Dear parents, the class trip is on Friday. Please send a packed lunch. Reply to confirm.'",
          ].join("\n"),
          from: "Parent",
          source: "chat",
        },
        "",
      ),
    "Alexa quick check (#143)": () => new ClaudeQuickCheck(common).buildRequest("swimming on Saturday at ten and dry cleaning"),
    "board add and change (#80)": () =>
      new ClaudeExtractor({ ...common, rules }).buildRequest(
        {
          text: "move practice to 5pm",
          from: "Kitchen",
          source: "board",
          candidates: [{ ref: "E1", kind: "event", title: "Practice", date: "2026-11-29", time: "10:00" }],
        },
        "",
      ),
    "Calendar tab add box (#144)": () =>
      new ClaudeExtractor({ ...common, rules }).buildRequest({ text: "swimming Saturday at 10", from: "Kitchen", source: "board", only: "event" }, ""),
    "Tasks tab add box (#144)": () =>
      new ClaudeExtractor({ ...common, rules }).buildRequest({ text: "book the vet", from: "Kitchen", source: "board", only: "task" }, ""),
    share: () =>
      new ClaudeShareExtractor(common).buildRequest({
        file: { kind: "pdf", mediaType: "application/pdf", data: samplePdf() },
        note: null,
        from: "Parent",
        rulesText: "",
        existing: [{ ref: "E1", kind: "event", title: "Club social", date: "2026-11-28", time: "18:00", theirs: true }],
        deadlineAt: 0,
      }),
    "board change": () =>
      new ClaudeBoardChange({ ...common, rules }).buildRequest(
        {
          item: { kind: "event", title: "Practice", date: "2026-11-27", startTime: null, endTime: null, location: null, details: "", project: null },
          text: "make it 5pm",
        },
        "",
      ),
    email: () => emailRequest([]),
    "email with a PDF": () => emailRequest([pdf]),
  };
}
