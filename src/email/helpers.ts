import { createHash } from "node:crypto";
import type { ActivitySource } from "../activity/log.js";
import { UNTRUSTED_SENDER_LINE } from "../integrations/eventDescription.js";
import type { EmailMessage } from "../integrations/types.js";
import { localNow } from "../time.js";

/**
 * How the note on a "Sort out" task starts when the job gives up on an
 * email. The board's Inbox spots these by it, so change both together.
 */
export const GAVE_UP_NOTE = "Family Board couldn't read this email";

/** A message ID as it may appear in logs: short and not reversible. */
export function idHash(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 12);
}

/** The part of an address after the @, which may appear in logs. */
export function senderDomain(address: string): string {
  return address.split("@")[1] ?? "unknown";
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether the rules Doc lists this sender. Decided in code, from the Doc's
 * text, so nothing in an email can change the answer.
 *
 * Trusted if the Doc contains the full address, or the sender's domain on
 * its own (for example "oakfield-primary.example", to trust everyone at
 * the school). A domain that only appears inside someone's address, like
 * "gmail.com" in "granny@gmail.com", doesn't trust the whole domain.
 */
export function isTrustedSender(address: string, rulesText: string): boolean {
  const at = address.lastIndexOf("@");
  if (at < 1) return false;
  const text = rulesText.toLowerCase();
  const addr = address.toLowerCase();
  const domain = addr.slice(at + 1);
  const fullAddress = new RegExp(`(?<![\\w.+-])${escapeRegExp(addr)}(?![\\w-])`);
  const bareDomain = new RegExp(`(?<![@\\w.-])${escapeRegExp(domain)}(?![\\w-]|\\.\\w)`);
  return fullAddress.test(text) || bareDomain.test(text);
}

/**
 * A school year such as "2027/28", "(2027/28)", "2027-28" or "2027/2028",
 * anywhere in a title. Only two years in a row count, so "2027-05" and
 * "2025/27" are left alone.
 */
const SCHOOL_YEAR = /\(?\b((?:19|20)\d\d)\s*[/\-–]\s*(\d{4}|\d{2})\b\)?/g;

function withoutSchoolYear(title: string): string {
  return title.replace(SCHOOL_YEAR, (whole, first: string, second: string) => {
    const next = Number(first) + 1;
    const follows = second.length === 4 ? Number(second) === next : Number(second) === next % 100;
    return follows ? " " : whole;
  });
}

/**
 * Lower-case letters, digits and single spaces, for spotting duplicates:
 * "P.E. Day!" -> "pe day". A school-year label is dropped wherever it sits
 * (#206), so "2027/28 Term 5 ends" and "Term 5 ends (2027/28)" match.
 */
export function normaliseTitle(title: string): string {
  return withoutSchoolYear(title)
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function duplicateKey(kind: "task" | "event", title: string, date: string | null): string {
  return `${kind}|${normaliseTitle(title)}|${date ?? ""}`;
}

/** The first line of a note, at most 200 characters: no email body text beyond a short summary. */
export function oneLine(text: string): string {
  const first = text.trim().split(/\r?\n/)[0]?.trim() ?? "";
  return first.length <= 200 ? first : `${first.slice(0, 199).trimEnd()}…`;
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Lines added to every item made from an email, so it can be traced back:
 * the subject, sender and date, "From email" with the Gmail message ID, and
 * any warnings.
 */
export function provenance(
  email: EmailMessage,
  options: { trusted: boolean; unread: string[]; timeZone: string },
): string {
  const sent = localNow(email.sentAt, options.timeZone);
  const lines = [
    `From email (Gmail message ${email.id}): "${truncate(email.subject, 120)}" from ${email.fromAddress || "an unknown sender"}, sent ${sent.dayName} ${sent.date}.`,
  ];
  if (!options.trusted) lines.push(UNTRUSTED_SENDER_LINE);
  if (options.unread.length) lines.push(`Not read: ${options.unread.join(", ")}.`);
  return lines.join("\n");
}

/** The activity log's source for an email: its subject, cut as in `provenance`. */
export function emailSource(subject: string): ActivitySource {
  return { type: "email", label: truncate(subject, 120) };
}

export function sortOutTitle(email: Pick<EmailMessage, "fromAddress" | "subject"> | null, id: string): string {
  if (!email) return `Sort out: an email that couldn't be read (Gmail message ${id})`;
  return truncate(`Sort out: email from ${email.fromAddress || "unknown sender"} about ${email.subject}`, 200);
}
