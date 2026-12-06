/**
 * The "Original email" page's rules for attachments (#198): which can be
 * shown on the board, and how they're described. Only images and PDFs are
 * ever served, and only when their first bytes say they're what the email
 * claims, so an HTML or SVG file (which could run script) is never served
 * from the board's address.
 */

/** Larger than Gmail sends (25 MB), so in practice every image and PDF. */
export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

export type ViewableType = "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "application/pdf";

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/pjpeg", "image/gif", "image/webp"]);

/** What the email says an attachment is, if the board can show that kind: an image page, or a PDF opened as it is. */
export function viewableKind(mimeType: string): "image" | "pdf" | null {
  const t = mimeType.toLowerCase().split(";")[0]!.trim();
  if (IMAGE_TYPES.has(t)) return "image";
  if (t === "application/pdf") return "pdf";
  return null;
}

export function kindOf(type: ViewableType): "image" | "pdf" {
  return type === "application/pdf" ? "pdf" : "image";
}

/** The type from the file's first bytes, or null if it isn't one the board shows. */
export function sniffViewable(bytes: Uint8Array): ViewableType | null {
  const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
  const ascii = (at: number, s: string) => [...s].every((ch, i) => bytes[at + i] === ch.charCodeAt(0));
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(0, "%PDF-")) return "application/pdf";
  return null;
}

/** "512 bytes", "240 KB", "1.2 MB". */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

/** When an email was sent, in the family's timezone: "Mon 23 Nov 2026, 14:05". */
export function sentLine(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")} ${get("year")}, ${get("hour")}:${get("minute")}`;
}
