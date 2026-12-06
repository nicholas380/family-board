import { CREATED_BY_MARKER } from "./types.js";

/**
 * Reading and writing a calendar event's description, one paragraph
 * (separated by a blank line) at a time.
 *
 * Several hands write to the same description: Family Board (its details,
 * About, the Proposed note and its marker), the email, share and voice jobs
 * (where it came from, and what changed), people on the wall board (notes),
 * and people in Google Calendar (anything they type). `parse` sorts the
 * paragraphs into those kinds; `build` writes them back in their original
 * order. Family Board only ever replaces the paragraphs it owns (details,
 * About, Proposed, marker); every other paragraph is kept word for word.
 */

export const ABOUT = "About: ";
export const PROPOSED_NOTE = "Proposed: suggested by Family Board, please confirm.";
export const NOTE_PREFIX = "Note from the board";
/** "Why check: PTA events always need a check": why Family Board made an item Proposed. Cleared on Keep. */
export const CHECK_PREFIX = "Why check: ";
/**
 * The warning line the email job puts under "From email …" for a sender who
 * isn't on the trusted list. See `withoutUntrustedLine`.
 */
export const UNTRUSTED_SENDER_LINE = "Sender isn't on the trusted list in the rules Doc: check before acting.";

/** "Jo, Robin" -> ["Jo", "Robin"]. Splits on commas, "&" and "and". */
export function aboutNames(about: string | null): string[] {
  return (about ?? "").split(/\s*(?:,|&|\band\b)\s*/i).map((n) => n.trim()).filter(Boolean);
}

/** ["Jo", "Robin"] -> "Jo, Robin", or null for nobody. */
export function joinAbout(names: readonly string[]): string | null {
  return names.length > 0 ? names.join(", ") : null;
}

/**
 * One name as Family Board writes it on an About line: starts with a capital
 * letter, at most three words, letters, digits, apostrophes, full stops and
 * hyphens only ("Jo", "Whole family", "Mrs O'Neill").
 */
const ABOUT_NAME = /^\p{Lu}[\p{L}\p{M}\p{N}'’.-]*(?: [\p{L}\p{M}\p{N}'’.-]+){0,2}$/u;
const ABOUT_NAME_MAX = 40;

/**
 * True when a paragraph is an About line in the form Family Board writes:
 * one line, "About: " then a list of names. Anything else that happens to
 * start with "About: " (a person's own "About: parking is round the back")
 * is their text, and is left alone.
 */
export function isAboutLine(text: string): boolean {
  const t = text.trim();
  if (!t.startsWith(ABOUT) || t.includes("\n")) return false;
  const rest = t.slice(ABOUT.length).trim();
  if (!rest) return false;
  // Split as aboutNames does, but an empty part ("Jo,, Robin") doesn't count as a name list.
  const parts = rest.split(/\s*(?:,|&|\band\b)\s*/i);
  return parts.every((n) => n.length > 0 && n.length <= ABOUT_NAME_MAX && ABOUT_NAME.test(n));
}

export type ParagraphKind =
  | "details"
  | "about"
  | "proposed"
  | "createdBy"
  | "note"
  | "provenance"
  | "history"
  | "check"
  | "other";

export interface Paragraph {
  readonly kind: ParagraphKind;
  /** Exactly as it was in the description. */
  readonly text: string;
}

export interface EventDescription {
  /** Family Board's details: the paragraphs at the start that aren't any other kind. */
  details: string;
  about: string | null;
  proposed: boolean;
  createdBy: boolean;
  /** Notes written on the wall board ("Note from the board …"). */
  readonly notes: readonly string[];
  /** Where it came from: "From email …", "From a shared …", "Said by …", "Said to Alexa …", "Sent by … from ChatGPT …", "Added on the board by …", "From voice …". */
  readonly provenance: readonly string[];
  /** What changed: "Changed by email …", "Cancelled by share …". */
  readonly history: readonly string[];
  /** Why it needs a check ("Why check: …"), without the prefix, or null. */
  whyCheck: string | null;
  /** Anything else, for example text a person typed in Google Calendar. */
  readonly other: readonly string[];
  /**
   * Every paragraph in order. `build` writes these back, putting the current
   * values of the four owned fields above in place of the originals.
   */
  readonly paragraphs: readonly Paragraph[];
}

/** Kinds `build` writes from the fields above rather than from `paragraphs`. */
const OWNED = new Set<ParagraphKind>(["details", "about", "proposed", "createdBy"]);

/**
 * Where a paragraph goes when it isn't there yet: after others of its kind,
 * otherwise before the first paragraph of a later kind, otherwise at the end.
 * This is also the order Family Board writes a new event in.
 */
const RANK: Record<Exclude<ParagraphKind, "other">, number> = {
  details: 0,
  provenance: 1,
  history: 2,
  check: 3,
  about: 4,
  proposed: 5,
  createdBy: 6,
  note: 7,
};

const PROVENANCE = /^(From email|From a shared|From voice|Said by|Said to|Sent by|Added on the board by)\b/;
/** One per change source the engine has (changes/engine.ts). Add "voice" when it arrives. */
const HISTORY = /^(((Changed|Cancelled) by (email|share))\b|Changed on the board( by\b|\s*\())/;
/** "Assumed: …" goes on the line before whatever it's about (see withAssumption). */
const ASSUMED = /^Assumed: .*\n/;

function kindOf(text: string): Exclude<ParagraphKind, "details" | "other"> | null {
  const t = text.trim();
  if (isAboutLine(t)) return "about";
  if (t === PROPOSED_NOTE) return "proposed";
  if (t === CREATED_BY_MARKER) return "createdBy";
  if (t.startsWith(NOTE_PREFIX)) return "note";
  if (t.startsWith(CHECK_PREFIX)) return "check";
  const body = t.replace(ASSUMED, "");
  if (PROVENANCE.test(body)) return "provenance";
  if (HISTORY.test(body)) return "history";
  return null;
}

export function parse(description: string): EventDescription {
  const paragraphs: Paragraph[] = [];
  let leading = true;
  let sawAbout = false;
  for (const text of description === "" ? [] : description.split("\n\n")) {
    let kind = kindOf(text);
    // Only the first About line is Family Board's; a second one is someone's own text, kept word for word.
    if (kind === "about") {
      if (sawAbout) kind = null;
      sawAbout = true;
    }
    if (kind) leading = false;
    paragraphs.push({ kind: kind ?? (leading ? "details" : "other"), text });
  }
  return fromParagraphs(paragraphs);
}

function fromParagraphs(paragraphs: Paragraph[]): EventDescription {
  const texts = (kind: ParagraphKind) => paragraphs.filter((p) => p.kind === kind).map((p) => p.text);
  return {
    details: detailsOf(paragraphs),
    about: aboutOf(paragraphs),
    proposed: paragraphs.some((p) => p.kind === "proposed"),
    createdBy: paragraphs.some((p) => p.kind === "createdBy"),
    notes: texts("note"),
    provenance: texts("provenance"),
    history: texts("history"),
    whyCheck: whyCheckOf(paragraphs),
    other: texts("other"),
    paragraphs,
  };
}

function detailsOf(paragraphs: readonly Paragraph[]): string {
  return paragraphs.filter((p) => p.kind === "details").map((p) => p.text).join("\n\n").trim();
}

function whyCheckOf(paragraphs: readonly Paragraph[]): string | null {
  const p = paragraphs.find((x) => x.kind === "check");
  return p ? p.text.trim().slice(CHECK_PREFIX.length).trim() || null : null;
}

function aboutOf(paragraphs: readonly Paragraph[]): string | null {
  const p = paragraphs.find((x) => x.kind === "about");
  return p ? p.text.trim().slice(ABOUT.length) : null;
}

/** The text of an owned paragraph for its current value, or null if it shouldn't be there. */
function ownedText(d: EventDescription, kind: ParagraphKind): string | null {
  switch (kind) {
    case "details":
      return d.details.trim() || null;
    case "about":
      return d.about ? `${ABOUT}${d.about}` : null;
    case "proposed":
      return d.proposed ? PROPOSED_NOTE : null;
    case "createdBy":
      return d.createdBy ? CREATED_BY_MARKER : null;
    default:
      return null;
  }
}

function unchanged(d: EventDescription, kind: ParagraphKind): boolean {
  const was = (k: ParagraphKind) => d.paragraphs.some((p) => p.kind === k);
  switch (kind) {
    case "details":
      return d.details.trim() === detailsOf(d.paragraphs);
    case "about":
      return (d.about || null) === aboutOf(d.paragraphs);
    case "proposed":
      return d.proposed === was("proposed");
    case "createdBy":
      return d.createdBy === was("createdBy");
    default:
      return true;
  }
}

/**
 * The description as text. Paragraphs Family Board doesn't own are written
 * back exactly as they were, in the same order. An owned field that hasn't
 * changed keeps its original paragraphs too, so `build(parse(x)) === x`.
 */
export function build(d: EventDescription): string {
  const out: Paragraph[] = [];
  const placed = new Set<ParagraphKind>();
  for (const p of d.paragraphs) {
    if (!OWNED.has(p.kind) || unchanged(d, p.kind)) {
      out.push(p);
      continue;
    }
    // Changed: the new value goes where the first of the old ones was.
    if (placed.has(p.kind)) continue;
    placed.add(p.kind);
    const text = ownedText(d, p.kind);
    if (text !== null) out.push({ kind: p.kind, text });
  }
  for (const kind of OWNED) {
    if (placed.has(kind) || d.paragraphs.some((p) => p.kind === kind)) continue;
    const text = ownedText(d, kind);
    if (text !== null) insert(out, { kind, text });
  }
  return out.map((p) => p.text).join("\n\n");
}

/** Puts a paragraph in its place by RANK (see above). */
function insert(paragraphs: Paragraph[], p: Paragraph): void {
  const lastSame = paragraphs.map((x) => x.kind).lastIndexOf(p.kind);
  if (lastSame >= 0) {
    paragraphs.splice(lastSame + 1, 0, p);
    return;
  }
  const rank = RANK[p.kind as Exclude<ParagraphKind, "other">] ?? Infinity;
  const later = paragraphs.findIndex((x) => x.kind !== "other" && RANK[x.kind as Exclude<ParagraphKind, "other">] > rank);
  paragraphs.splice(later >= 0 ? later : paragraphs.length, 0, p);
}

/** Adds a paragraph that isn't one Family Board owns (for example a history line) in its place. */
export function withParagraph(d: EventDescription, text: string): EventDescription {
  const kind = kindOf(text) ?? "other";
  if (OWNED.has(kind)) throw new Error(`withParagraph: ${kind} is set through its field`);
  const paragraphs = [...d.paragraphs];
  insert(paragraphs, { kind, text });
  return { ...fromParagraphs(paragraphs), details: d.details, about: d.about, proposed: d.proposed, createdBy: d.createdBy };
}

/** The description without its "Why check:" line: what Keep does. Everything else stays word for word. */
export function withoutCheck(d: EventDescription): EventDescription {
  if (!d.paragraphs.some((p) => p.kind === "check")) return d;
  const paragraphs = d.paragraphs.filter((p) => p.kind !== "check");
  return { ...fromParagraphs(paragraphs), details: d.details, about: d.about, proposed: d.proposed, createdBy: d.createdBy };
}

/** The same for a task's notes, which are plain lines. */
export function withoutCheckText(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.startsWith(CHECK_PREFIX))
    .join("\n");
}

/** `details` with a "Why check: …" paragraph in its place. */
export function withCheckLine(details: string, why: string): string {
  return build(withParagraph(parse(details), `${CHECK_PREFIX}${why}`));
}

/**
 * An HTML tag, such as <br> or <p>. The Google Calendar web app sometimes
 * saves a description someone edited as HTML, with tags instead of blank
 * lines, so its paragraphs can't be told apart.
 */
const HTML_TAG = /<\/?[a-z][a-z0-9]*\b[^>]*>/i;

export function hasHtml(description: string): boolean {
  return HTML_TAG.test(description);
}

/**
 * Applies an update's details text to the current description.
 *
 * `incoming` is read like a description: its leading details paragraphs
 * replace Family Board's details, and any other paragraph in it that isn't
 * already there (such as a new "Changed by email" line) is added in its
 * place. Every paragraph already in `current` that Family Board doesn't own
 * is kept, so a note added on the board between reading the event and
 * updating it isn't lost, and passing an event's whole text back changes
 * nothing.
 *
 * If the description has HTML in it, nothing in it is replaced: Family
 * Board can't tell its details from a person's text or notes. The new
 * details and history line are added at the end instead, in that order.
 */
export function withDetails(current: EventDescription, incoming: string): EventDescription {
  const next = parse(incoming);
  const html = current.paragraphs.some((p) => hasHtml(p.text));
  let d: EventDescription = html ? { ...current } : { ...current, details: next.details };
  const have = new Set(current.paragraphs.map((p) => p.text.trim()));
  for (const p of next.paragraphs) {
    if (have.has(p.text.trim())) continue;
    if (html && (p.kind === "details" || !OWNED.has(p.kind))) {
      d = appended(d, p.text);
    } else if (!OWNED.has(p.kind)) {
      d = withParagraph(d, p.text);
    } else {
      continue;
    }
    have.add(p.text.trim());
  }
  return d;
}

/** Adds a paragraph at the very end, as one Family Board doesn't own, so it's never replaced later. */
function appended(d: EventDescription, text: string): EventDescription {
  const paragraphs = [...d.paragraphs, { kind: "other" as const, text }];
  return { ...fromParagraphs(paragraphs), details: d.details, about: d.about, proposed: d.proposed, createdBy: d.createdBy };
}

/**
 * Removes a stale "Sender isn't on the trusted list" line from where the
 * event came from. Used only when a trusted sender's update touches the
 * event: items made before the rules Doc was read properly (23 Nov 2026)
 * carry the warning wrongly. This is the only change Family Board ever
 * makes to a provenance paragraph; every other line in it is kept.
 */
export function withoutUntrustedLine(d: EventDescription): EventDescription {
  if (!d.paragraphs.some((p) => p.kind === "provenance" && hasUntrustedLine(p.text))) return d;
  const paragraphs = d.paragraphs.map((p) =>
    p.kind === "provenance" && hasUntrustedLine(p.text) ? { kind: p.kind, text: withoutUntrustedLineText(p.text) } : p,
  );
  return { ...fromParagraphs(paragraphs), details: d.details, about: d.about, proposed: d.proposed, createdBy: d.createdBy };
}

/** The same for a task's notes, which are plain lines. */
export function withoutUntrustedLineText(text: string): string {
  return text
    .split("\n")
    .filter((line) => line.trim() !== UNTRUSTED_SENDER_LINE)
    .join("\n");
}

function hasUntrustedLine(text: string): boolean {
  return text.split("\n").some((line) => line.trim() === UNTRUSTED_SENDER_LINE);
}

/** The description without Family Board's bookkeeping (About, Proposed, marker): what a person reads. */
export function readableText(description: string): string {
  return parse(description)
    .paragraphs.filter((p) => p.kind !== "about" && p.kind !== "proposed" && p.kind !== "createdBy")
    .map((p) => p.text)
    .join("\n\n");
}

/**
 * One name as a capture writes it after "Said by" or "Sent by": the phone
 * token's owner, or the board screen's name ("Sam", "Kitchen"). At most
 * two words, so a line someone typed isn't read as a name.
 */
const SENDER = String.raw`(\p{Lu}[\p{L}\p{M}'’-]{0,29}(?: [\p{L}\p{M}'’-]{1,30})?)`;

/** Each way an item reaches Family Board, read back from the line the capture wrote (#184). */
const SOURCE_LINES: { pattern: RegExp; label: (m: RegExpExecArray) => string }[] = [
  { pattern: new RegExp(String.raw`^Said by ${SENDER} to (Siri|Alexa)\b`, "u"), label: (m) => `From ${m[1]}, via ${m[2]}` },
  { pattern: /^Said to Alexa\b/, label: () => "Via Alexa" },
  { pattern: new RegExp(String.raw`^Sent by ${SENDER} from (ChatGPT|Claude)\b`, "u"), label: (m) => `From ${m[1]}, via ${m[2]}` },
  { pattern: new RegExp(String.raw`^From a shared (PDF|image) sent by ${SENDER},`, "u"), label: (m) => `From ${m[2]}, via a shared ${m[1]}` },
  { pattern: new RegExp(String.raw`^Added on the board by ${SENDER}[.,]`, "u"), label: (m) => `Added on the board (${m[1]})` },
  { pattern: /^From email\b/, label: () => "Via email" },
  // Before #184 the capture's line didn't say how: "Said by Sam." (or "Said by Alexa.", or a board screen's name).
  { pattern: new RegExp(String.raw`^Said by ${SENDER}[.:,]`, "u"), label: (m) => (m[1] === "Alexa" ? "Via Alexa" : `From ${m[1]}`) },
];

/**
 * Who sent an item and how, for the board (#184): "From Alex, via
 * ChatGPT", "Via Alexa", "Via email", or null if its notes or description
 * don't say. Read from the line a capture wrote. That line goes after
 * whatever Claude wrote from the captured words, so the last one counts:
 * the name is always the phone token's owner, never the captured text.
 */
export function itemSource(text: string): string | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    for (const { pattern, label } of SOURCE_LINES) {
      const m = pattern.exec(line);
      if (m) return label(m);
    }
  }
  return null;
}

/** The line the email job writes on every item it makes: "From email (Gmail message 18c2…)…". */
const EMAIL_LINE = /^From email \(Gmail message ([0-9a-f]{8,40})\)/;

/**
 * The Gmail message an item came from (#198), read from the provenance line
 * the email job wrote, or null if its notes or description have none. Only
 * a whole line starting "From email (Gmail message …)" counts, and the last
 * one wins (as in `itemSource`), so text quoted from an email can't point
 * the board at a different message.
 */
export function emailIdIn(text: string): string | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = EMAIL_LINE.exec(lines[i]!.trim());
    if (m) return m[1]!;
  }
  return null;
}

/** The share's footer, with the kept file's key on the end (#199): "From a shared PDF sent by …. Original: 3a7b…". */
const SHARED_LINE = /^From a shared (PDF|image) sent by .*\. Original: ([0-9a-f]{64})$/;

/**
 * The shared file an item came from (#199): its key and kind, read from the
 * footer the share service wrote, or null if there's none (or the file
 * wasn't kept). As with `emailIdIn`, only a whole line counts, and the last
 * one wins.
 */
export function sharedFileIn(text: string): { key: string; kind: "pdf" | "image" } | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = SHARED_LINE.exec(lines[i]!.trim());
    if (m) return { key: m[2]!, kind: m[1] === "PDF" ? "pdf" : "image" };
  }
  return null;
}
