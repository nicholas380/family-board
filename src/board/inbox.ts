import type { ActivityRecord, ChangeField } from "../activity/log.js";
import { errorKind, type Logger } from "../log.js";
import { addDays, dayNameOf, localNow } from "../time.js";
import { anchorFor } from "./attention.js";
import type { BoardData, BoardItem } from "./data.js";
import type { BoardSettings } from "./settings.js";
import { inboxTone, needsYou, whoAndDoer, type InboxRowView, type InboxType } from "./shared.js";
import { personColour } from "./view.js";

/**
 * The Inbox (#68): what Family Board has added or changed, and what it
 * needs a person to check, as one list on Home.
 *
 * Two sources:
 * - Rows that need a person come from the items themselves (everything in
 *   Needs sorting), so nothing is missed even if the activity log has no
 *   record of it or can't be read. A "Sort out" task from an email the job
 *   gave up on is "Couldn't read"; anything else is "Check new task" or
 *   "Check new event". Suggested changes to a person's event (#81) come
 *   from `suggested` records, until applied or ignored (#82).
 * - "Couldn't add" rows come from `failed` records (#117): something in a
 *   shared file that couldn't be written. There's no item, so the row is
 *   built from the record, and goes when someone taps Seen, when the same
 *   item is added later (shared again), or after 7 days.
 * - New and Changed rows come from the activity log: `added` and `proposed`
 *   records are New (a proposed item is only New once it's no longer
 *   Proposed), `changed` and `cancelled` are Changed. One row per item.
 *
 * A New or Changed row goes when someone taps Seen (shared by every
 * screen, kept in board state), when someone confirms or dismisses the item
 * on the board (those records clear everything before them; a change made
 * on the board is a Changed row like any other), when the item
 * no longer exists, or after 7 days. Shopping is left out: its own tab
 * shows it, and it would flood the Inbox.
 *
 * Order: rows that need a person first, then New and Changed, each newest
 * first.
 */

/** New and Changed rows drop out after this long, even if nobody taps Seen. */
export const INBOX_DAYS = 7;
const DAY_MS = 86_400_000;
/** The change on a Changed row is cut to this many characters. */
export const CHANGE_MAX = 160;
const DETAILS_SHOWN = 80;

const NEW_ACTIONS = new Set<ActivityRecord["action"]>(["added", "proposed"]);
const CHANGED_ACTIONS = new Set<ActivityRecord["action"]>(["changed", "cancelled"]);
/** A tick on a Proposed task and its Undo (#104), or a change of who's doing it (#110): no row, and not where it came from. */
const TICKS = new Set<ActivityRecord["action"]>(["completed", "reopened", "claim_changed", "about_changed", "project_changed", "converted"]);
/** Records that say where an item came from, for its source line. */
const ARRIVED_ACTIONS = new Set<ActivityRecord["action"]>(["added", "proposed", "gave_up"]);

export interface InboxEntry {
  type: InboxType;
  item: BoardItem;
  /** When it arrived or changed (ISO), for the order and the source line. Null if nothing says. */
  at: string | null;
  /** The activity record's source label, e.g. "Email: KS1 Nativity Ticket Request". */
  sourceLabel: string | null;
  /** Changed rows and suggestions: the combined from → to of each field. */
  change: Partial<Record<ChangeField, { from: string | null; to: string | null }>>;
  /** Changed rows: an event or task was cancelled. */
  cancelled: boolean;
  /** Suggestions: why, from the newest suggestion (e.g. "The letter says swimming now starts at 10:30."). */
  reason?: string;
  /** The activity records the row stands for (what Seen marks). */
  records: string[];
}

export interface Inbox {
  entries: InboxEntry[];
  needYou: number;
  newOrChanged: number;
}

/**
 * A confirm or dismiss on the board: not a row itself, it clears what came
 * before it. Other board records (a change made on the board) are rows.
 */
const clears = (r: ActivityRecord) => r.source.type === "board" && (r.action === "confirmed" || r.action === "dismissed");

const keyOf = (kind: "task" | "event", id: string) => `${kind}:${id}`;
const byNewest = (a: { at: string | null }, b: { at: string | null }) => {
  if (a.at === b.at) return 0;
  if (a.at === null) return 1;
  if (b.at === null) return -1;
  return Date.parse(b.at) - Date.parse(a.at);
};

/**
 * Builds the Inbox from the board's data and the activity log's records
 * (newest first or in any order). `records` null means the log couldn't be
 * read: the rows that need a person are still there.
 */
export function buildInbox(data: BoardData, records: ActivityRecord[] | null, now: Date): Inbox {
  const seen = data.inboxSeen;
  const cutoff = now.getTime() - INBOX_DAYS * DAY_MS;
  const recent = (records ?? []).filter((r) => {
    const t = Date.parse(r.at);
    return t >= cutoff && t <= now.getTime();
  });

  const items = new Map(data.openItems.map((i) => [keyOf(i.kind, i.id), i]));
  const waiting = new Map(data.needsSorting.map((i) => [keyOf(i.kind, i.id), i]));

  const entries: InboxEntry[] = [];

  // ---- Couldn't add: from `failed` records, which have no item ----
  // Shared again and added this time: the row has done its job.
  const addedLater = (f: ActivityRecord) =>
    recent.some((r) => NEW_ACTIONS.has(r.action) && r.item.kind === f.item.kind && r.item.title === f.item.title && Date.parse(r.at) > Date.parse(f.at));
  for (const r of recent) {
    if (r.action !== "failed" || seen[r.id] || addedLater(r)) continue;
    entries.push({
      type: "couldnt-add", item: failedItem(r), at: r.at, sourceLabel: r.source.label,
      change: {}, cancelled: false, records: [r.id],
    });
  }

  // Each item's records, oldest first.
  const byItem = new Map<string, ActivityRecord[]>();
  for (const r of [...recent].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))) {
    if (r.action === "failed") continue;
    const key = keyOf(r.item.kind, r.item.id);
    byItem.set(key, [...(byItem.get(key) ?? []), r]);
  }
  /** A confirm or dismiss on the board clears everything about the item before it. */
  const clearedUntil = (list: ActivityRecord[]) =>
    Math.max(-Infinity, ...list.filter(clears).map((r) => Date.parse(r.at)));

  // ---- Needs you: from the items ----
  for (const [key, item] of waiting) {
    const list = byItem.get(key) ?? [];
    const mine = list.filter((r) => !clears(r) && !TICKS.has(r.action));
    const arrived = [...mine].reverse().find((r) => ARRIVED_ACTIONS.has(r.action)) ?? mine[mine.length - 1] ?? null;
    const gaveUp = item.gaveUp || list.some((r) => r.action === "gave_up");
    entries.push({
      type: gaveUp ? "couldnt-read" : item.kind === "task" ? "check-task" : "check-event",
      item,
      at: arrived?.at ?? item.createdAt,
      sourceLabel: arrived?.source.label ?? null,
      change: {},
      cancelled: false,
      records: [],
    });
  }

  // ---- From the log: suggestions, New and Changed ----
  for (const [key, list] of byItem) {
    const item = items.get(key);
    if (!item || waiting.has(key)) continue;
    if (item.project === "Shopping" || list.some((r) => r.where.project === "Shopping")) continue;
    const since = clearedUntil(list);
    const live = list.filter((r) => !clears(r) && Date.parse(r.at) > since);

    // A suggestion applied or ignored in the Inbox (#82) is done: its row goes.
    const suggestions = live.filter((r) => r.action === "suggested" && !data.suggestionsDone?.[r.id]);
    if (suggestions.length > 0) {
      const newest = suggestions[suggestions.length - 1]!;
      entries.push({
        type: "suggested", item, at: newest.at, sourceLabel: newest.source.label,
        change: combine(suggestions), cancelled: false, records: suggestions.map((r) => r.id),
        ...(newest.reason ? { reason: newest.reason } : {}),
      });
    }

    const unseen = live.filter((r) => (NEW_ACTIONS.has(r.action) || CHANGED_ACTIONS.has(r.action)) && !seen[r.id]);
    if (unseen.length === 0) continue;
    const newest = unseen[unseen.length - 1]!;
    const changes = unseen.filter((r) => CHANGED_ACTIONS.has(r.action));
    const changed = CHANGED_ACTIONS.has(newest.action);
    entries.push({
      type: changed ? "changed" : "new",
      item,
      at: newest.at,
      sourceLabel: newest.source.label,
      change: changed ? combine(changes) : {},
      cancelled: changed && changes.some((r) => r.action === "cancelled"),
      // Every record of the item so far, so Seen clears them all; a later one shows again.
      records: list.filter((r) => !clears(r) && r.action !== "suggested").map((r) => r.id),
    });
  }

  const first = entries.filter((e) => needsYou(e.type)).sort(byNewest);
  const rest = entries.filter((e) => !needsYou(e.type)).sort(byNewest);
  return { entries: [...first, ...rest], needYou: first.length, newOrChanged: rest.length };
}

/** What a `failed` record says about the item that wasn't written, as a BoardItem for its row. */
function failedItem(r: ActivityRecord): BoardItem {
  return {
    kind: r.item.kind,
    // The record's ID: there's no item, and it keeps the row's anchor unique.
    id: r.id,
    title: r.item.title,
    date: r.where.date ?? r.where.due ?? null,
    time: r.where.time ?? null,
    endTime: r.where.endTime ?? null,
    project: r.where.project ?? null,
    about: null,
    assignee: null,
    proposed: false,
    createdByService: false,
    note: "",
    createdAt: r.at,
    boardNotes: [],
    reason: null,
    gaveUp: false,
  };
}

/** Each field's from → to across several records, oldest first; fields that ended where they started are dropped. */
export function combine(list: ActivityRecord[]): InboxEntry["change"] {
  const out: InboxEntry["change"] = {};
  for (const r of list) {
    for (const [field, ft] of Object.entries(r.change ?? {}) as [ChangeField, { from: string | null; to: string | null }][]) {
      const before = out[field];
      out[field] = before ? { from: before.from, to: ft.to } : { ...ft };
    }
  }
  for (const field of Object.keys(out) as ChangeField[]) {
    if (out[field]!.from === out[field]!.to) delete out[field];
  }
  return out;
}

/**
 * Reads the activity log for the Inbox: one read, the last 7 days. If it
 * can't be read, the Inbox still shows what needs a person (from the items),
 * and a WARNING is logged with the error kind only, never titles.
 */
export async function readInboxRecords(
  reader: { list(options: { since?: Date }): Promise<ActivityRecord[]> } | undefined,
  now: Date,
  log: Logger,
): Promise<ActivityRecord[] | null> {
  if (!reader) return [];
  try {
    return await reader.list({ since: new Date(now.getTime() - INBOX_DAYS * DAY_MS) });
  } catch (err) {
    log.warn("board.inbox_log_unavailable", { error: errorKind(err) });
    return null;
  }
}

// ---------------------------------------------------------------------------
// What each row says
// ---------------------------------------------------------------------------

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Tue 1 Dec" */
export function dayDate(date: string): string {
  return `${dayNameOf(date).slice(0, 3)} ${Number(date.slice(8, 10))} ${MONTHS[Number(date.slice(5, 7)) - 1]}`;
}

/** "Sun 27 Dec to Tue 29 Dec" for an event over several days (#228), or "Sun 27 Dec". */
export function dayDates(date: string, lastDate?: string | null): string {
  return lastDate && lastDate > date ? `${dayDate(date)} to ${dayDate(lastDate)}` : dayDate(date);
}

/** When something arrived: "today 19:21", "yesterday", or "Mon 23 Nov". */
export function arrived(iso: string, now: Date, timeZone: string): string {
  const then = localNow(new Date(iso), timeZone);
  const today = localNow(now, timeZone).date;
  if (then.date === today) return `today ${then.time}`;
  if (then.date === addDays(today, -1)) return "yesterday";
  return dayDate(then.date);
}

/** "Kids · due Tue 1 Dec", or "Calendar · Wed 9 Dec, 16:00". */
export function whereLine(item: BoardItem): string {
  if (item.kind === "event") {
    return item.date ? `Calendar · ${dayDates(item.date, item.lastDate)}${item.time ? `, ${item.time}` : ""}` : "Calendar";
  }
  return [item.project, item.date ? `due ${dayDate(item.date)}` : ""].filter(Boolean).join(" · ");
}

/** What Family Board did and what it's asking, for a row that needs a person. */
export function question(entry: Pick<InboxEntry, "type" | "item" | "reason">): string {
  const { item } = entry;
  const reason = item.reason ? ` ${item.reason}` : "";
  switch (entry.type) {
    case "check-task":
      return `Added to ${item.project ?? "Todoist"}${item.date ? `, due ${dayDate(item.date)}` : ""}.${reason} Keep it?`;
    case "check-event":
      return `Added to the calendar for ${item.date ? dayDates(item.date, item.lastDate) : "a day to check"}${item.time ? `, ${item.time}` : ""}.${reason} Keep it?`;
    case "couldnt-read":
      return "Family Board couldn't read this email, so it needs a person. Tap Done once it's sorted.";
    case "couldnt-add":
      return "Family Board couldn't add this. Share it again: anything already on the board is skipped.";
    case "suggested":
      return `Family Board thinks this has changed.${entry.reason ? ` ${clip(entry.reason, 200)}` : ""} Apply the change?`;
    default:
      return "";
  }
}

const FIELD_LABELS: Record<ChangeField, string> = {
  title: "Title",
  date: "Date",
  dueDate: "Due",
  startTime: "Time",
  endTime: "Ends",
  location: "Place",
  details: "Details",
};
const FIELD_ORDER: ChangeField[] = ["date", "dueDate", "startTime", "endTime", "location", "title", "details"];

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

/** The change, shortened: "Time 18:00 → 17:30 · Place: Village hall". */
export function changeLine(entry: Pick<InboxEntry, "change" | "cancelled">): string {
  const parts: string[] = entry.cancelled ? ["Cancelled"] : [];
  for (const field of FIELD_ORDER) {
    const ft = entry.change[field];
    if (!ft) continue;
    // "Cancelled: …" in the title says the same as "Cancelled".
    if (entry.cancelled && field === "title") continue;
    const show = (v: string) => (field === "date" || field === "dueDate" ? dayDate(v) : v);
    const label = FIELD_LABELS[field];
    if (field === "details") {
      parts.push(ft.to ? `Details: ${clip(ft.to, DETAILS_SHOWN)}` : "Details removed");
    } else if (ft.from && ft.to) {
      parts.push(field === "title" ? `Renamed from "${clip(ft.from, 60)}"` : `${label} ${show(ft.from)} → ${show(ft.to)}`);
    } else if (ft.to) {
      parts.push(`${label}: ${show(ft.to)}`);
    } else {
      parts.push(`${label} removed`);
    }
  }
  return clip(parts.join(" · "), CHANGE_MAX);
}

export interface InboxRowOptions {
  settings: BoardSettings;
  nightColours: boolean;
  now: Date;
  timeZone: string;
  /** Put before each row's element ID, so it doesn't clash with the same item elsewhere on the page. */
  anchorPrefix?: string;
  /** Items can be changed from the board: rows get a Change button. */
  change?: boolean;
  /** The tab's back path, for the change page ("" for Home). */
  back?: string;
}

/** Works out what a row shows and which buttons it gets. */
export function inboxRowView(entry: InboxEntry, opts: InboxRowOptions): InboxRowView {
  const { item, type } = entry;
  const { who } = whoAndDoer(item.about, item.assignee);
  const check = type === "check-task" || type === "check-event";
  const source = [entry.sourceLabel ?? "", entry.at ? arrived(entry.at, opts.now, opts.timeZone) : ""].filter(Boolean).join(" · ");
  return {
    type,
    kind: item.kind,
    id: item.id,
    anchor: `${opts.anchorPrefix ?? ""}${anchorFor(item)}`,
    title: item.title,
    question: needsYou(type) ? question(entry) : "",
    change: type === "changed" || type === "suggested" ? changeLine(entry) : "",
    who,
    colour: personColour(who, opts.settings, opts.nightColours),
    where: whereLine(item),
    source,
    records: type === "new" || type === "changed" || type === "suggested" || type === "couldnt-add" ? entry.records : [],
    changeHref:
      opts.change && type !== "couldnt-add" && item.project !== "Shopping"
        ? `/board/change?kind=${item.kind}&id=${encodeURIComponent(item.id)}&back=${encodeURIComponent(opts.back ?? "")}`
        : null,
    keep: check && item.proposed,
    remove: check && item.createdByService,
    // A "Sort out" or "Check" task that isn't Proposed can only be done.
    done: item.kind === "task" && (type === "couldnt-read" || (check && !item.proposed)),
    seen: type === "new" || type === "changed" || type === "couldnt-add",
  };
}

/** The label's tone, for the CSS class. */
export const toneClass = (type: InboxType) => `ilabel ilabel-${inboxTone(type)}`;
