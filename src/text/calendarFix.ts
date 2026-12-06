import type { CalendarAdmin, RawEvent, TextFields } from "../integrations/calendarAdmin.js";
import { sleep as defaultSleep, type Sleep } from "../integrations/retry.js";
import { localNow } from "../time.js";
import { repairMojibake } from "./mojibake.js";

/**
 * What `npm run fix-calendar-text` changes: garbled characters (see
 * mojibake.ts) and trailing spaces in each event's title, description and
 * location. With `stripTimes`, also a leading "1430 " or "14:30 " on a title
 * when it matches the event's own start time.
 */

const FIELDS = ["summary", "description", "location"] as const;
type Field = (typeof FIELDS)[number];

export interface EventFix {
  event: RawEvent;
  /** YYYY-MM-DD in the family's timezone (the first date, for a repeating series). */
  date: string;
  /** HH:MM, or null for an all-day event. */
  time: string | null;
  /** Only the fields that change, with their new values. */
  changes: TextFields;
}

export interface TimeSuggestion {
  event: RawEvent;
  date: string;
  time: string;
  /** The title after the other fixes. */
  before: string;
  after: string;
}

export interface FixPlan {
  fixes: EventFix[];
  /** Titles starting with the event's own start time. Applied only with stripTimes. */
  timeSuggestions: TimeSuggestion[];
}

/** "1430 ", "14:30 ", "0930 " at the start of a title, followed by more text. */
const LEADING_TIME = /^([01]\d|2[0-3]):?([0-5]\d)\s+(?=\S)/;

export function cleanText(text: string): string {
  return repairMojibake(text).trimEnd();
}

export function planFixes(events: RawEvent[], options: { timeZone: string; stripTimes: boolean }): FixPlan {
  const fixes: EventFix[] = [];
  const timeSuggestions: TimeSuggestion[] = [];
  for (const event of events) {
    if (event.status === "cancelled") continue;
    const { date, time } = when(event, options.timeZone);
    const changes: TextFields = {};
    for (const field of FIELDS) {
      const value = event[field];
      if (value === undefined) continue;
      const cleaned = cleanText(value);
      if (cleaned !== value) changes[field] = cleaned;
    }

    const title = changes.summary ?? event.summary ?? "";
    const m = LEADING_TIME.exec(title);
    if (m && time && `${m[1]}:${m[2]}` === time) {
      const after = title.slice(m[0].length);
      timeSuggestions.push({ event, date, time, before: title, after });
      if (options.stripTimes) changes.summary = after;
    }

    if (Object.keys(changes).length > 0) fixes.push({ event, date, time, changes });
  }
  const byDate = (a: { date: string; time: string | null }, b: { date: string; time: string | null }) =>
    `${a.date} ${a.time ?? ""}`.localeCompare(`${b.date} ${b.time ?? ""}`);
  return { fixes: fixes.sort(byDate), timeSuggestions: timeSuggestions.sort(byDate) };
}

function when(event: RawEvent, timeZone: string): { date: string; time: string | null } {
  if (event.start?.dateTime) {
    const local = localNow(new Date(event.start.dateTime), timeZone);
    return { date: local.date, time: local.time };
  }
  return { date: (event.start?.date ?? "").slice(0, 10) || "no date", time: null };
}

export interface ApplyResult {
  done: number;
  failures: { fix: EventFix; error: string }[];
}

/** Patches one event at a time, pausing between them. A failure is recorded and the rest carry on. */
export async function applyFixes(
  admin: CalendarAdmin,
  fixes: EventFix[],
  options: { pauseMs?: number; sleep?: Sleep; onProgress?: (done: number, total: number) => void } = {},
): Promise<ApplyResult> {
  const pause = options.pauseMs ?? 250;
  const sleep = options.sleep ?? defaultSleep;
  const result: ApplyResult = { done: 0, failures: [] };
  for (const [i, fix] of fixes.entries()) {
    if (i > 0) await sleep(pause);
    try {
      await admin.patchText(fix.event.id, fix.changes);
      result.done++;
    } catch (err) {
      result.failures.push({ fix, error: err instanceof Error ? err.message : String(err) });
    }
    options.onProgress?.(i + 1, fixes.length);
  }
  return result;
}

// ---- The report printed to the terminal ----

const LABEL: Record<Field, string> = { summary: "title", description: "description", location: "location" };

/** Quoted, with control characters shown as \u0080 so they can be seen. */
export function visible(text: string): string {
  const shown = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, (c) =>
    c === "\n" ? "\\n" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `"${shown}"`;
}

/** For long text: the part around the first difference. */
function excerpts(before: string, after: string): [string, string] {
  if (before.length <= 120 && after.length <= 120) return [before, after];
  let i = 0;
  while (i < before.length && before[i] === after[i]) i++;
  const from = Math.max(0, i - 30);
  const cut = (s: string) => `${from > 0 ? "…" : ""}${s.slice(from, i + 60)}${s.length > i + 60 ? "…" : ""}`;
  return [cut(before), cut(after)];
}

function heading(e: { event: RawEvent; date: string; time: string | null }): string {
  const repeats = e.event.recurrence ? " (repeating series)" : e.event.recurringEventId ? " (one changed date in a series)" : "";
  return `${e.date}${e.time ? ` ${e.time}` : ""}${repeats}`;
}

export function formatPlan(plan: FixPlan, options: { apply: boolean; stripTimes: boolean }): string[] {
  const lines: string[] = [];
  for (const fix of plan.fixes) {
    lines.push(heading(fix));
    for (const field of FIELDS) {
      const next = fix.changes[field];
      if (next === undefined) continue;
      const [b, a] = excerpts(fix.event[field] ?? "", next);
      lines.push(`  ${LABEL[field]}: ${visible(b)}`, `  ${" ".repeat(LABEL[field].length)}  -> ${visible(a)}`);
    }
    lines.push("");
  }

  if (!options.stripTimes && plan.timeSuggestions.length > 0) {
    lines.push(`Could also remove the leading time (${plan.timeSuggestions.length}): add --strip-times to include these.`);
    for (const s of plan.timeSuggestions) lines.push(`  ${heading(s)}: ${visible(s.before)} -> ${visible(s.after)}`);
    lines.push("");
  }

  const counts = FIELDS.map((f) => [LABEL[f], plan.fixes.filter((x) => x.changes[f] !== undefined).length] as const)
    .filter(([, n]) => n > 0)
    .map(([label, n]) => `${n} ${label}`)
    .join(", ");
  const n = plan.fixes.length;
  const events = `${n} event${n === 1 ? "" : "s"}`;
  if (n === 0) lines.push("Nothing to change.");
  else if (options.apply) lines.push(`Changing ${events} (${counts}).`);
  else lines.push(`${events} would change (${counts}). Nothing has been written: run again with --apply to change them.`);
  return lines;
}

export function formatResult(result: ApplyResult): string[] {
  const lines = [`Done: ${result.done} changed, ${result.failures.length} failed.`];
  for (const f of result.failures) {
    lines.push(`  Failed: ${heading(f.fix)} ${visible(f.fix.event.summary ?? "")} (event ${f.fix.event.id}): ${f.error}`);
  }
  if (result.failures.length > 0) lines.push("Running the script again retries only what's still wrong.");
  return lines;
}
