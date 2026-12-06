import {
  eventEntry,
  fromTo,
  type ActivityChange,
  type ActivityEntry,
  type ActivityReader,
  type ActivityRecord,
  type ActivitySource,
} from "../activity/log.js";
import type { EmailExtraction, ItemSuggestion } from "../domain/types.js";
import { oneLine } from "../email/helpers.js";
import { parse } from "../integrations/eventDescription.js";
import type { CalendarStore, StoredEvent } from "../integrations/types.js";
import { errorKind, type Logger } from "../log.js";
import { CANCELLED_PREFIX, type RefTarget } from "./engine.js";

/**
 * Suggested changes to a person's event (#81). The email job and /share
 * never change a person's event (CLAUDE.md); when a letter affects one,
 * Claude suggests the change instead, and it becomes a `suggested` record in
 * the activity log for the Inbox. Nothing is written to the event here.
 * Applying or ignoring a suggestion is #82 (board/change.ts, board/actions.ts).
 *
 * Decided in code, not on the model's say-so:
 * - The ref must be one of the person's events we listed, and the event,
 *   fetched fresh, must still be a person's. A suggestion for Family Board's
 *   own item, or an unknown ref, is dropped (those go through updates).
 * - Only fields that differ from the event as it is now are kept. A
 *   suggestion that changes nothing is dropped.
 * - Dedupe: if the same change (same item, same from → to for every field)
 *   is already suggested and nothing has happened to the item since, no new
 *   record is made, across emails and shares alike.
 *
 * Logs carry counts only, never titles or reasons.
 */

type Changes = Pick<EmailExtraction, "updates" | "cancellations"> & Partial<Pick<EmailExtraction, "suggestions">>;

/**
 * Turns Claude's updates and cancellations for a person's event into
 * suggestions, and leaves the rest for the change engine (#113). The tool has
 * no separate suggestions list (with one, its compiled grammar was too large
 * for the API), so Claude sends a change to any listed event by its ref, and
 * code decides by the ref whose event it is. A cancellation becomes a title
 * starting "Cancelled: ". Only an event's own fields carry over: moreDetails
 * and dueDate don't apply to a suggestion.
 */
export function splitPersonChanges<T extends Changes>(extraction: T, personRefs: ReadonlyMap<string, RefTarget>): T & { suggestions: ItemSuggestion[] } {
  const suggestions: ItemSuggestion[] = [...(extraction.suggestions ?? [])];
  const updates = extraction.updates.filter((u) => {
    if (!personRefs.has(u.ref)) return true;
    const { title, date, startTime, endTime, location, details } = u.changes;
    suggestions.push({ ref: u.ref, changes: { title, date, startTime, endTime, location, details }, reason: u.reason });
    return false;
  });
  const cancellations = extraction.cancellations.filter((c) => {
    const target = personRefs.get(c.ref);
    if (!target) return true;
    const title = target.title.startsWith(CANCELLED_PREFIX) ? target.title : `${CANCELLED_PREFIX}${target.title}`;
    suggestions.push({ ref: c.ref, changes: { ...NO_SUGGESTED_CHANGES, title: title.slice(0, 200) }, reason: c.reason });
    return false;
  });
  return { ...extraction, updates, cancellations, suggestions };
}

const NO_SUGGESTED_CHANGES: ItemSuggestion["changes"] = { title: null, date: null, startTime: null, endTime: null, location: null, details: null };

/** The fields a suggestion can change, as on the event. */
export const SUGGESTION_FIELDS = ["title", "date", "startTime", "endTime", "location", "details"] as const;

export interface SuggestContext {
  suggestions: ItemSuggestion[];
  /** Refs of the person's events we listed for Claude. Family Board's own refs are not in here. */
  personRefs: ReadonlyMap<string, RefTarget>;
  calendar: CalendarStore;
  source: ActivitySource;
  /** Whether the sender is trusted. An untrusted one is noted in the reason. */
  trusted: boolean;
  /** For dedupe. Without it, every suggestion is recorded. */
  reader?: Partial<ActivityReader>;
  /** Suggestions already made in this run, for dedupe before they're written. */
  pending?: ActivityEntry[];
  log: Logger;
  /** The log event prefix: "email" or "share". */
  logAs: string;
}

/** Turns Claude's suggestions into `suggested` entries to record. Never throws. */
export async function suggestionEntries(ctx: SuggestContext): Promise<ActivityEntry[]> {
  if (!ctx.suggestions?.length) return [];
  const entries: ActivityEntry[] = [];
  let dropped = 0;
  let repeated = 0;

  let log: ActivityRecord[] | null = null;
  const logged = async (): Promise<ActivityRecord[]> => {
    if (log) return log;
    try {
      log = (await ctx.reader?.list?.()) ?? [];
    } catch (err) {
      // Better a repeated row than a lost suggestion.
      ctx.log.warn(`${ctx.logAs}.suggestions_log_unread`, { error: errorKind(err) });
      log = [];
    }
    return log;
  };

  for (const s of ctx.suggestions) {
    const target = ctx.personRefs.get(s.ref);
    let event: StoredEvent | null = null;
    try {
      event = target?.kind === "event" ? await ctx.calendar.get(target.id) : null;
    } catch (err) {
      ctx.log.warn(`${ctx.logAs}.suggestion_fetch_failed`, { error: errorKind(err) });
    }
    if (!event || event.createdByService) {
      dropped++;
      continue;
    }
    const change = changeOf(event, s.changes);
    if (!change) {
      dropped++;
      continue;
    }
    const already = [...(ctx.pending ?? []), ...entries].some((e) => e.item.id === event.id && sameChange(e.change, change));
    if (already || stillSuggested(await logged(), event.id, change)) {
      repeated++;
      continue;
    }
    entries.push({ ...eventEntry("suggested", event, ctx.source), change, reason: reasonFor(s.reason, ctx.trusted) });
  }

  ctx.log.info(`${ctx.logAs}.suggestions`, { suggested: entries.length, dropped, repeated });
  return entries;
}

/** A person's events from today on, soonest first, for suggestions. */
export function personEvents(events: StoredEvent[], today: string, max: number) {
  return events
    .filter((e) => !e.createdByService && e.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date) || (a.startTime ?? "").localeCompare(b.startTime ?? ""))
    .slice(0, max)
    .map((e) => ({ id: e.id, title: e.title, date: e.date, time: e.startTime }));
}

/** Only the fields that differ from the event as it is now, or null if none do. */
export function changeOf(event: StoredEvent, changes: ItemSuggestion["changes"]): ActivityChange | null {
  const change: ActivityChange = {};
  for (const field of SUGGESTION_FIELDS) {
    const to = changes[field];
    if (to === null) continue;
    const from = currentValue(event, field);
    if (from === to) continue;
    change[field] = fromTo(field, from, to);
  }
  return Object.keys(change).length > 0 ? change : null;
}

/**
 * A field as a suggestion compares it, empty as null. For details, only the
 * description's own details paragraph (`parse`), as the Change button sees it
 * (`changeItemOf`) and as Apply replaces it: board notes, history and other
 * paragraphs are kept by Apply, so they're no part of the suggestion (#93).
 */
export function currentValue(event: StoredEvent, field: (typeof SUGGESTION_FIELDS)[number]): string | null {
  return field === "details" ? parse(event.details).details.trim() || null : (event[field] ?? null);
}

/**
 * Whether the same change to this item is already suggested and still
 * waiting: there's a `suggested` record with the same from → to, and no
 * record of anything else happening to the item since (applying or ignoring
 * it, #82, or any other change).
 */
export function stillSuggested(records: ActivityRecord[], itemId: string, change: ActivityChange): boolean {
  const ofItem = records.filter((r) => r.item.id === itemId).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  let waiting = false;
  for (const r of ofItem) {
    if (r.action === "suggested") {
      if (sameChange(r.change, change)) waiting = true;
    } else {
      waiting = false;
    }
  }
  return waiting;
}

function sameChange(a: ActivityChange | undefined, b: ActivityChange): boolean {
  if (!a) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof ActivityChange>;
  for (const k of keys) {
    if (a[k]?.from !== b[k]?.from || a[k]?.to !== b[k]?.to) return false;
  }
  return true;
}

const UNTRUSTED = "The sender isn't on the trusted list.";

function reasonFor(reason: string, trusted: boolean): string {
  const line = oneLine(reason);
  if (trusted || /trusted list/i.test(line)) return line;
  return `${line} ${UNTRUSTED}`;
}
