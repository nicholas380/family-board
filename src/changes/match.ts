import type { ExtractedEvent, ItemSuggestion, ItemUpdate } from "../domain/types.js";
import { normaliseTitle, truncate } from "../email/helpers.js";
import type { StoredEvent } from "../integrations/types.js";
import { CANCELLED_PREFIX, type RefTarget } from "./engine.js";
import { currentValue } from "./suggest.js";

/**
 * A new event that's already on the board under another title (#115): a
 * school letter for "Christmas disco" when someone typed "School Christmas
 * disco" on the same day. Exact title matches were already skipped
 * (`duplicateKey`); this catches the near ones. Decided in code, not on the
 * model's say-so, and nothing here writes anything:
 *
 * - Same calendar day, and titles that share enough words after dropping
 *   punctuation and filler (`titleSimilarity` ≥ `TITLE_MATCH_THRESHOLD`).
 *   Linked events (a later pick-up) and cancelled ones aren't candidates.
 * - Claude sometimes notes "may duplicate E12" in an event's details. That
 *   names a candidate, which then needs only `HINTED_MATCH_THRESHOLD`; it
 *   never makes a match on another day, and the note itself is taken out.
 * - One match that's a person's: a suggestion (changes/suggest.ts) with only
 *   what their event lacks: times, location, details. Never a write.
 * - One match that's Family Board's own: an update for the change engine,
 *   with the same fields.
 * - Either, lacking nothing: nothing at all (`skipped`).
 * - More than one match: a "Check:" task, and no event, rather than a guess.
 */

/** Share of the shorter title's words the other must also have. 0.75: "christmas disco" matches "school christmas disco", not "christmas lunch". */
export const TITLE_MATCH_THRESHOLD = 0.75;
/** The same, for an event Claude itself said this may duplicate. */
export const HINTED_MATCH_THRESHOLD = 0.5;

/** Words that don't tell two events apart. */
const FILLER = new Set(["school", "the", "trip", "a", "an", "and", "of", "for", "at", "to", "from", "on", "in"]);

/** A title's words, without punctuation, and without filler unless `all`. */
export function titleWords(title: string, all = false): Set<string> {
  return new Set(normaliseTitle(title).split(" ").filter((w) => w && (all || !FILLER.has(w))));
}

/**
 * How alike two titles are, 0 to 1: the share of the shorter one's words
 * that the other has too. A title that's all filler ("The trip") keeps it.
 */
export function titleSimilarity(a: string, b: string): number {
  let wa = titleWords(a);
  let wb = titleWords(b);
  if (wa.size === 0 || wb.size === 0) {
    wa = titleWords(a, true);
    wb = titleWords(b, true);
  }
  if (wa.size === 0 || wb.size === 0) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared / Math.min(wa.size, wb.size);
}

/** A sentence where Claude says this may be the same as a listed item. */
const HINT_SENTENCE = /[^.\n]*\b(?:duplicat\w*|same (?:event )?as)\b[^.\n]*\bE[1-9]\d{0,3}\b[^.\n]*\.?/gi;

/** The refs Claude said this event may duplicate ("may duplicate E12"). */
export function hintedRefs(e: Pick<ExtractedEvent, "details" | "assumed">): string[] {
  const text = [e.details, e.assumed ?? ""].join("\n");
  return [...text.matchAll(HINT_SENTENCE)].flatMap((m) => [...m[0].matchAll(/\bE[1-9]\d{0,3}\b/g)].map((r) => r[0]));
}

/** Details without the "may duplicate E12" note: the ref means nothing to a person. */
export function withoutHint(details: string): string {
  return details.replace(HINT_SENTENCE, "").replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

/** The events on the board this one may be, under the rules above. */
export function candidatesFor(e: ExtractedEvent, board: readonly StoredEvent[], hinted: ReadonlySet<string> = new Set()): StoredEvent[] {
  return board.filter((b) => {
    if (b.date !== e.date || b.forEventId || b.title.startsWith(CANCELLED_PREFIX)) return false;
    const score = titleSimilarity(e.title, b.title);
    return score >= (hinted.has(b.id) ? HINTED_MATCH_THRESHOLD : TITLE_MATCH_THRESHOLD);
  });
}

/** What the new event has that the existing one lacks: times, location, details. Null if nothing. */
export function lacking(existing: StoredEvent, e: ExtractedEvent): Pick<ItemSuggestion["changes"], "startTime" | "endTime" | "location" | "details"> | null {
  const fill = {
    startTime: !existing.startTime && e.startTime ? e.startTime : null,
    endTime: !existing.startTime && e.startTime && e.endTime ? e.endTime : null,
    location: !existing.location?.trim() && e.location?.trim() ? e.location.trim().slice(0, 300) : null,
    details: !currentValue(existing, "details") && withoutHint(e.details) ? withoutHint(e.details).slice(0, 2000) : null,
  };
  return Object.values(fill).some((v) => v !== null) ? fill : null;
}

export interface DuplicateMatches {
  /** Positions in `events` not to write, with the ID of the event they match (null: unsure, a Check task instead). */
  matched: Map<number, string | null>;
  /** For Family Board's own events: updates for the change engine, by ref. */
  updates: ItemUpdate[];
  /** For a person's events: suggestions, by ref (also added to `personRefs`). */
  suggestions: ItemSuggestion[];
  /** "Check:" tasks to add instead of an event: title and why. */
  checks: { title: string; why: string }[];
  /** Matches that lacked nothing, so nothing was done. */
  skipped: number;
}

export interface MatchContext {
  /** The new events, after routine planning. Only ordinary ones (no `forEvent`) are matched. */
  events: readonly ExtractedEvent[];
  /** Every event on the board around now. */
  board: readonly StoredEvent[];
  /** Refs already given to Claude. A matched event without one gets one here. */
  refs: Map<string, RefTarget>;
  personRefs: Map<string, RefTarget>;
  /** How a "Check:" title says where it came from: "email says", "shared file says". */
  says: string;
  /** The suggestion's or update's reason. */
  reason: string;
}

/** Sorts out which new events are already on the board (see above). */
export function matchDuplicates(ctx: MatchContext): DuplicateMatches {
  const out: DuplicateMatches = { matched: new Map(), updates: [], suggestions: [], checks: [], skipped: 0 };
  ctx.events.forEach((e, i) => {
    if ((e.forEvent ?? null) !== null) return;
    const hinted = new Set(hintedRefs(e).flatMap((ref) => {
      const t = ctx.refs.get(ref);
      return t?.kind === "event" ? [t.id] : [];
    }));
    const found = candidatesFor(e, ctx.board, hinted);
    if (found.length === 0) return;
    if (found.length > 1) {
      out.matched.set(i, null);
      out.checks.push({
        title: truncate(`Check: ${e.title} on ${e.date}: ${ctx.says} it, and it may be one of ${found.length} events already that day`, 200),
        why: `it could be one of ${found.length} events already on ${e.date}, so it wasn't added again`,
      });
      return;
    }
    const existing = found[0]!;
    out.matched.set(i, existing.id);
    const fill = lacking(existing, e);
    if (!fill) {
      out.skipped++;
      return;
    }
    const ref = refFor(existing, ctx.refs, ctx.personRefs);
    const changes = { title: null, date: null, ...fill };
    if (existing.createdByService) {
      out.updates.push({ ref, changes: { ...changes, dueDate: null }, reason: ctx.reason });
    } else {
      out.suggestions.push({ ref, changes, reason: ctx.reason });
    }
  });
  return out;
}

/** The ref for an event on the board: the one Claude saw, or a new one. A person's goes in `personRefs` too. */
function refFor(event: StoredEvent, refs: Map<string, RefTarget>, personRefs: Map<string, RefTarget>): string {
  let ref = [...refs].find(([, t]) => t.kind === "event" && t.id === event.id)?.[0];
  if (!ref) {
    let n = refs.size + 1;
    while (refs.has(`E${n}`)) n++;
    ref = `E${n}`;
    refs.set(ref, { kind: "event", id: event.id, title: event.title });
  }
  if (!event.createdByService) personRefs.set(ref, refs.get(ref)!);
  return ref;
}
