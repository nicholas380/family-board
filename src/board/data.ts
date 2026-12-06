import { taskNotesParts } from "../changes/engine.js";
import { GAVE_UP_NOTE } from "../email/helpers.js";
import { emailIdIn, itemSource, sharedFileIn, parse, UNTRUSTED_SENDER_LINE } from "../integrations/eventDescription.js";
import { repairMojibake } from "../text/mojibake.js";
import type { CalendarStore, RulesSource, StoredEvent, StoredTask, TaskStore } from "../integrations/types.js";
import { errorKind, type Logger } from "../log.js";
import { addDays, dayNameOf, localNow } from "../time.js";
import { type BoardSettings, DEFAULT_SETTINGS, parseBoardSettings } from "./settings.js";
import { namesNotInRules, parseSettingsBundle, SettingsBundleSchema, type SettingProblem } from "./settingsSheet.js";


/**
 * Everything the wall board shows, in the family's timezone.
 *
 * - today: events today, and open tasks due today or overdue.
 * - tomorrow: events tomorrow, tasks due tomorrow, and the prep tasks linked
 *   to tomorrow's events ("For event:"), whatever their due date: what needs
 *   to be ready.
 * - needsSorting: everything Proposed, plus "Sort out:" and "Check:" tasks,
 *   oldest first.
 * - week: the 7 days after tomorrow, grouped by day.
 * - shopping: open tasks in Shopping.
 * - calendar: CALENDAR_PAGES pages of four weeks of events, Monday first,
 *   starting this week's Monday (for the Calendar tab's grid, which shows one
 *   page at a time, #207). An all-day event over several days is on
 *   each day it covers.
 * - projects: open tasks in each project other than Shopping, leaving out
 *   anything in needsSorting (for the Tasks tab).
 * - openItems: every open task and every event read (a week back to six
 *   months ahead), so the Inbox can tell whether an item still exists.
 *
 * Proposed events further ahead than six months are read too, on their own
 * (#206), so a far-off event that needs checking is in Needs sorting and the
 * Inbox as soon as it's added, not months later. Days are only ever shown
 * within the usual window, so they don't appear anywhere else.
 */

export interface BoardItem {
  kind: "task" | "event";
  id: string;
  title: string;
  /** Event date, or task due date. */
  date: string | null;
  /** Event start time (HH:MM), null for all-day events and tasks. */
  time: string | null;
  endTime: string | null;
  /**
   * An event over several days: its last day (see StoredEvent.lastDate). On the
   * Calendar tab's later days it covers, `time` is null, so it shows as an all-day bar.
   */
  lastDate?: string | null;
  project: string | null;
  about: string | null;
  assignee: string | null;
  proposed: boolean;
  createdByService: boolean;
  /** The first line of the notes or details, at most 120 characters, ending "…" when there's more. */
  note: string;
  /** The whole of the notes or details, when `note` doesn't show it all (#200): the tray shows it. */
  details?: string;
  /** When it was created (ISO), if the store says. */
  createdAt: string | null;
  /** Notes written on the board, oldest first, e.g. "Leave by 15:00 (Kitchen, 23 Nov)". */
  boardNotes: string[];
  /**
   * Why Family Board is asking, from what its notes already say: "It
   * guessed …" (an "Assumed:" line), why it didn't make a change, or that
   * the sender isn't trusted. Null if they don't say.
   */
  reason: string | null;
  /** A "Sort out" task from an email the job gave up on. */
  gaveUp: boolean;
  /**
   * Who sent it and how, for an item Family Board made: "From Alex, via
   * ChatGPT", "Via email" (#184). Null if its notes don't say.
   */
  source?: string | null;
  /**
   * The Gmail message it came from, for an item the email job made (#198):
   * the board's "Original email" page reads it from here, never from the request.
   */
  emailId?: string;
  /**
   * The shared PDF or image it came from, kept in storage (#199): the
   * board's "Original file" page reads the key from here, never from the request.
   */
  sharedFile?: { key: string; kind: "pdf" | "image" };
}

/** What the board keeps itself about tasks: claims on tasks a person made, notes, and recent Shopping deletions. */
export interface BoardExtras {
  claims: Record<string, string>;
  notes: Record<string, { text: string; by: string; at: string }[]>;
  /** Shopping items deleted on the board lately (they can be put back for 10 minutes). */
  deleted?: DeletedItem[];
  /** Activity record ID -> when it was marked Seen in the Inbox. */
  inboxSeen?: Record<string, string>;
  /** `suggested` record ID -> when it was applied or ignored in the Inbox. */
  suggestionsDone?: Record<string, string>;
}

export interface DeletedItem {
  id: string;
  title: string;
  /** When it was deleted (ISO). */
  at: string;
}

export interface BoardDay {
  date: string;
  dayName: string;
  events: BoardItem[];
}

export interface BoardData {
  generatedAt: string;
  today: { date: string; dayName: string; events: BoardItem[]; tasks: BoardItem[] };
  tomorrow: { date: string; dayName: string; events: BoardItem[]; tasks: BoardItem[]; prep: BoardItem[] };
  needsSorting: BoardItem[];
  week: { date: string; dayName: string; items: BoardItem[] }[];
  shopping: BoardItem[];
  /** Shopping items deleted on the board lately, newest first, for the Shopping island's Undo. */
  recentlyDeleted: DeletedItem[];
  calendar: BoardDay[];
  projects: { name: string; items: BoardItem[] }[];
  /** Every open task and every event read, for the Inbox. */
  openItems: BoardItem[];
  /** Activity record ID -> when it was marked Seen in the Inbox (from board state). */
  inboxSeen: Record<string, string>;
  /** `suggested` record ID -> when it was applied or ignored in the Inbox (from board state). */
  suggestionsDone: Record<string, string>;
  /** Sources that couldn't be read this time; their sections are missing items. */
  unavailable: ("tasks" | "calendar")[];
}

const NEEDS_SORTING_PREFIXES = ["Sort out:", "Check:"];
const EVENTS_BACK_DAYS = 7;
export const EVENTS_AHEAD_DAYS = 180;
export const CACHE_MS = 30_000;
const SETTINGS_CACHE_MS = 5 * 60_000;

/** Where the board's settings came from (#231), for /board/screen. */
export interface SettingsStatus {
  /**
   * sheet: read just now. copy: the last good copy (the Sheet couldn't be read).
   * reading: the stored copy, just after a start, while the Sheet is read (it hasn't failed).
   * doc: the rules Doc's lines (no Sheet set). defaults: nothing could be read.
   */
  source: "sheet" | "copy" | "reading" | "doc" | "defaults";
  readAt: Date | null;
  /** Settings that fell back to their default, and why. */
  problems: SettingProblem[];
  /** People names the rules Doc never mentions. */
  unknownNames: string[];
}
/** Projects shown on the Tasks tab, in order. Shopping has its own tab. */
export const TASK_PROJECTS = ["Kids", "Home", "Admin"];
/** The Calendar tab shows four weeks at a time (#207). */
export const CALENDAR_PAGE_DAYS = 28;
/** How many four-week pages the Calendar tab can flip through. They must end before EVENTS_AHEAD_DAYS, or the last days would look empty. */
export const CALENDAR_PAGES = 6;
export const CALENDAR_DAYS = CALENDAR_PAGE_DAYS * CALENDAR_PAGES;

export function noteLine(text: string): string {
  const [line, ...rest] = text.trim().split(/\r?\n/);
  const first = line?.trim() ?? "";
  if (first.length > 120) return `${first.slice(0, 119).trimEnd()}…`;
  return rest.some((l) => l.trim()) ? `${first.replace(/[.…]+$/, "")}…` : first;
}

/** The whole text, for the tray, when the row's one line (`noteLine`) leaves some out (#200). */
export function fullNote(text: string): string | undefined {
  const full = text.trim().replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n");
  return full && noteLine(full) !== full ? full : undefined;
}

/** `note`, and `details` when the note leaves some out. */
function noteFields(text: string): { note: string; details?: string } {
  const details = fullNote(text);
  return details ? { note: noteLine(text), details } : { note: noteLine(text) };
}

const REASON_MAX = 200;
const ASSUMED_LINE = /^Assumed: (.+)$/m;
const CHECK_LINE = /^Why check: (.+)$/m;
const NO_CHANGE_LINE = /^Family Board didn't change anything: (.+)$/m;

/** "It guessed …" and the like, from an item's notes or description (see BoardItem.reason). */
export function reasonIn(text: string): string | null {
  const sentence = (s: string) => {
    const t = s.trim().replace(/[.\s]+$/, "");
    return t ? `${t}.` : "";
  };
  const parts: string[] = [];
  const assumed = ASSUMED_LINE.exec(text)?.[1];
  if (assumed) parts.push(sentence(`It guessed ${assumed}`));
  const check = CHECK_LINE.exec(text)?.[1];
  if (check) parts.push(sentence(check));
  const noChange = NO_CHANGE_LINE.exec(text)?.[1];
  if (noChange) parts.push(sentence(`It didn't change anything: ${noChange}`));
  if (text.includes(UNTRUSTED_SENDER_LINE)) parts.push("The sender isn't on the trusted list.");
  const reason = parts.filter(Boolean).join(" ").replace(/\s+/g, " ");
  if (!reason) return null;
  return reason.length <= REASON_MAX ? reason : `${reason.slice(0, REASON_MAX - 1).trimEnd()}…`;
}

function taskItem(t: StoredTask): BoardItem {
  const own = taskNotesParts(t.notes).own;
  return {
    kind: "task", id: t.id, title: t.title, date: t.dueDate, time: null, endTime: null,
    project: t.project, about: t.about, assignee: t.assignee,
    proposed: t.proposed, createdByService: t.createdByService, ...noteFields(own), createdAt: t.createdAt,
    boardNotes: [], reason: reasonIn(t.notes), gaveUp: t.notes.startsWith(GAVE_UP_NOTE),
    source: t.createdByService ? itemSource(t.notes) : null,
    ...emailIdOf(t.createdByService, t.notes),
    ...sharedFileOf(t.createdByService, t.notes),
  };
}

/** `emailId`, on an item Family Board made whose notes name the email (#198). */
function emailIdOf(createdByService: boolean, text: string): { emailId?: string } {
  const id = createdByService ? emailIdIn(text) : null;
  return id ? { emailId: id } : {};
}

/** `sharedFile`, on an item Family Board made whose notes name a kept shared file (#199). */
function sharedFileOf(createdByService: boolean, text: string): { sharedFile?: { key: string; kind: "pdf" | "image" } } {
  const found = createdByService ? sharedFileIn(text) : null;
  return found ? { sharedFile: found } : {};
}

/** "Note from the board (Kitchen, 23 Nov): leave by 15:00" -> "leave by 15:00 (Kitchen, 23 Nov)" */
function readableNote(paragraph: string): string {
  const m = /^Note from the board \(([^)]*)\):\s*([\s\S]*)$/.exec(paragraph.trim());
  return m ? `${m[2]!.trim()} (${m[1]})` : paragraph.trim();
}

function fromEvent(e: StoredEvent): BoardItem {
  const { notes, paragraphs } = parse(e.details);
  // The row's subtitle is the item's own details: never where it came from, what changed, or the board's own lines.
  const details = paragraphs.filter((p) => p.kind === "details" || p.kind === "other").map((p) => p.text).join("\n\n");
  return {
    kind: "event", id: e.id, title: e.title, date: e.date, time: e.startTime, endTime: e.endTime,
    project: null, about: e.about, assignee: null,
    proposed: e.proposed, createdByService: e.createdByService, ...noteFields(details), createdAt: e.createdAt,
    boardNotes: notes.map(readableNote), reason: reasonIn(e.details), gaveUp: false,
    source: e.createdByService ? itemSource(e.details) : null,
    ...emailIdOf(e.createdByService, e.details),
    ...sharedFileOf(e.createdByService, e.details),
    ...(e.lastDate ? { lastDate: e.lastDate } : {}),
  };
}

/** Adds claims and notes kept in board state to the tasks they're about. */
export function withExtras(
  tasks: StoredTask[],
  extras: BoardExtras | null,
  timeZone: string,
): { tasks: StoredTask[]; notes: (id: string) => string[] } {
  if (!extras) return { tasks, notes: () => [] };
  return {
    tasks: tasks.map((t) => (t.assignee || !extras.claims[t.id] ? t : { ...t, assignee: extras.claims[t.id]! })),
    notes: (id) => (extras.notes[id] ?? []).map((n) => `${n.text} (${n.by}, ${shortDate(n.at, timeZone)})`),
  };
}

function shortDate(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short" }).format(new Date(iso));
}

/** A copy with `repairMojibake` applied to every text field (title, notes or details, location, …). */
function repairedText<T extends object>(item: T): T {
  const out = { ...item } as Record<string, unknown>;
  for (const [key, value] of Object.entries(out)) {
    if (typeof value === "string" && key !== "id") out[key] = repairMojibake(value);
  }
  return out as T;
}

/** All-day first, then by start time, then title. */
const byTime = (a: StoredEvent, b: StoredEvent) =>
  (a.startTime ?? "").localeCompare(b.startTime ?? "") || a.title.localeCompare(b.title);
/** Earliest due first (overdue at the top), then title. */
const byDue = (a: StoredTask, b: StoredTask) =>
  (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || a.title.localeCompare(b.title);

export function buildBoardData(
  storedTasks: StoredTask[],
  storedEvents: StoredEvent[],
  now: Date,
  timeZone: string,
  unavailable: BoardData["unavailable"] = [],
  extras: BoardExtras | null = null,
): BoardData {
  // Display only: garbled characters (e.g. from the iCloud import, or a later
  // email) are shown repaired. What's stored is unchanged.
  const allTasks = storedTasks.map(repairedText);
  const events = storedEvents.map(repairedText);
  const today = localNow(now, timeZone).date;
  const tomorrow = addDays(today, 1);
  const merged = withExtras(allTasks, extras, timeZone);
  const tasks = merged.tasks;
  const fromTask = (t: StoredTask): BoardItem => ({ ...taskItem(t), boardNotes: merged.notes(t.id) });
  const open = tasks.filter((t) => !t.completed);

  const eventsOn = (date: string) => events.filter((e) => e.date === date).sort(byTime);
  // The Calendar tab also shows an event on each later day it covers (#172), all-day
  // or timed. On those later days it has no start time, so it's a bar and sorts first.
  const coveringDay = (date: string) =>
    events
      .filter((e) => e.date === date || (e.date < date && (e.lastDate ?? e.date) >= date))
      .map((e) => (e.date < date ? { ...e, startTime: null } : e))
      .sort(byTime);

  const tomorrowEvents = eventsOn(tomorrow);
  const tomorrowIds = new Set(tomorrowEvents.map((e) => e.id));
  const prep = open.filter((t) => t.forEventId !== null && tomorrowIds.has(t.forEventId)).sort(byDue);
  const prepIds = new Set(prep.map((t) => t.id));

  const isSortOut = (title: string) => NEEDS_SORTING_PREFIXES.some((p) => title.startsWith(p));
  const sorting = [
    ...open.filter((t) => t.proposed || isSortOut(t.title)).map((t) => ({ at: t.createdAt, item: fromTask(t) })),
    ...events.filter((e) => e.proposed).map((e) => ({ at: e.createdAt, item: fromEvent(e) })),
  ].sort((a, b) => {
    // Oldest first; anything without a creation time goes last.
    if (a.at === b.at) return a.item.title.localeCompare(b.item.title);
    if (a.at === null) return 1;
    if (b.at === null) return -1;
    return a.at.localeCompare(b.at);
  });

  const week = Array.from({ length: 7 }, (_, i) => {
    const date = addDays(tomorrow, i + 1);
    return {
      date,
      dayName: dayNameOf(date),
      items: [...eventsOn(date).map(fromEvent), ...open.filter((t) => t.dueDate === date).sort(byDue).map(fromTask)],
    };
  });

  const sortingIds = new Set(sorting.map((s) => s.item.id));
  const weekdayIndex = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].indexOf(dayNameOf(today));
  const monday = addDays(today, -Math.max(0, weekdayIndex));
  const calendar = Array.from({ length: CALENDAR_DAYS }, (_, i) => {
    const date = addDays(monday, i);
    return { date, dayName: dayNameOf(date), events: coveringDay(date).map(fromEvent) };
  });
  const projects = TASK_PROJECTS.map((name) => ({
    name,
    items: open.filter((t) => t.project === name && !sortingIds.has(t.id)).sort(byDue).map(fromTask),
  }));

  return {
    generatedAt: now.toISOString(),
    today: {
      date: today,
      dayName: dayNameOf(today),
      events: eventsOn(today).map(fromEvent),
      tasks: open.filter((t) => t.dueDate !== null && t.dueDate <= today).sort(byDue).map(fromTask),
    },
    tomorrow: {
      date: tomorrow,
      dayName: dayNameOf(tomorrow),
      events: tomorrowEvents.map(fromEvent),
      tasks: open.filter((t) => t.dueDate === tomorrow && !prepIds.has(t.id)).sort(byDue).map(fromTask),
      prep: prep.map(fromTask),
    },
    needsSorting: sorting.map((s) => s.item),
    week,
    shopping: open.filter((t) => t.project === "Shopping").sort((a, b) => a.title.localeCompare(b.title)).map(fromTask),
    recentlyDeleted: [...(extras?.deleted ?? [])].sort((a, b) => b.at.localeCompare(a.at)),
    calendar,
    projects,
    openItems: [...open.map(fromTask), ...events.map(fromEvent)],
    inboxSeen: { ...(extras?.inboxSeen ?? {}) },
    suggestionsDone: { ...(extras?.suggestionsDone ?? {}) },
    unavailable,
  };
}

/** How far back Shopping's "Recently bought" looks. */
export const BOUGHT_DAYS = 7;

/** Reads the stores and caches the board for 30 seconds. Actions clear the cache. */
export class BoardDataService {
  private cached: { at: number; data: BoardData } | null = null;

  private cachedSettings: { at: number; settings: BoardSettings } | null = null;
  private status: SettingsStatus = { source: "defaults", readAt: null, problems: [], unknownNames: [] };
  /** Settings already warned about in the logs, so a broken Sheet doesn't fill them. */
  private readonly warned = new Set<string>();

  constructor(
    private readonly deps: {
      tasks: TaskStore;
      calendar: CalendarStore;
      timeZone: string;
      log: Logger;
      now?: () => Date;
      /** The rules Doc, for the "Board settings" section. Without it, the defaults apply. */
      rules?: RulesSource;
      /** The settings Sheet's bundle (#231). With it, the settings come from the Sheet and the Doc's lines are ignored. */
      settingsSheet?: RulesSource;
      /** Claims and notes the board keeps itself (from board state). */
      extras?: () => Promise<BoardExtras>;
    },
  ) {}

  clear(): void {
    this.cached = null;
  }

  /** The board settings, from the settings Sheet or else the rules Doc, re-read at most every 5 minutes. */
  async settings(): Promise<BoardSettings> {
    const now = (this.deps.now?.() ?? new Date()).getTime();
    if (this.cachedSettings && now - this.cachedSettings.at < SETTINGS_CACHE_MS) return this.cachedSettings.settings;
    let settings: BoardSettings;
    if (this.deps.settingsSheet) {
      settings = await this.fromSheet(this.deps.settingsSheet);
      // Nothing read yet, or only the stored copy while the Sheet is read: try again on the next
      // request rather than keeping the defaults, or an old copy, for 5 minutes.
      if (this.status.source === "defaults" || this.status.source === "reading") return settings;
    }
    else if (this.deps.rules) {
      const { text, fetchedAt } = await this.deps.rules.read({ timeoutMs: 1500 });
      settings = parseBoardSettings(text, this.deps.log);
      this.status = { source: text ? "doc" : "defaults", readAt: fetchedAt, problems: [], unknownNames: [] };
    } else settings = DEFAULT_SETTINGS;
    this.cachedSettings = { at: now, settings };
    return settings;
  }

  /** Where the settings came from, and what fell back to its default: for /board/screen. */
  settingsStatus(): SettingsStatus {
    return this.status;
  }

  private async fromSheet(sheet: RulesSource): Promise<BoardSettings> {
    const [bundle, rules] = await Promise.all([
      // The copy straight away, refreshed in the background; only the very first read waits for Google.
      sheet.read({ preferCopy: true }),
      this.deps.rules ? this.deps.rules.read({ timeoutMs: 1500, preferCopy: true }).catch(() => null) : Promise.resolve(null),
    ]);
    let parsed: ReturnType<typeof SettingsBundleSchema.safeParse> | null = null;
    try {
      parsed = bundle.text ? SettingsBundleSchema.safeParse(JSON.parse(bundle.text)) : null;
    } catch {
      parsed = null;
    }
    if (!parsed?.success) {
      this.warnOnce("settings sheet");
      this.status = {
        source: "defaults",
        readAt: null,
        problems: [
          {
            setting: "Settings Sheet",
            message:
              "Couldn't read the settings Sheet, and there's no earlier copy, so the board is using its defaults. Google may have been slow (it tries again on the next refresh), or the Sheet may not be shared with the board's service account.",
          },
        ],
        unknownNames: [],
      };
      return DEFAULT_SETTINGS;
    }
    const { settings, problems } = parseSettingsBundle(parsed.data);
    for (const p of problems) this.warnOnce(p.setting);
    this.status = {
      source: bundle.refreshing ? "reading" : bundle.fromFallback ? "copy" : "sheet",
      readAt: bundle.fetchedAt,
      problems,
      unknownNames: namesNotInRules(settings.names, rules?.text ?? ""),
    };
    return settings;
  }

  /** Names only the setting: its value, and any name in it, are the family's. */
  private warnOnce(setting: string): void {
    if (this.warned.has(setting)) return;
    this.warned.add(setting);
    this.deps.log.warn("board.setting_problem", { setting });
  }

  /** Shopping items ticked off in the last BOUGHT_DAYS days, newest first. Not cached: it's read only when asked for. */
  async bought(): Promise<{ id: string; title: string; at: string }[]> {
    const now = this.deps.now?.() ?? new Date();
    const since = new Date(now.getTime() - BOUGHT_DAYS * 86_400_000);
    const done = await this.deps.tasks.listCompleted("Shopping", since);
    return done.map((t) => ({ id: t.id, title: t.title, at: t.completedAt }));
  }

  async get(): Promise<BoardData> {
    const now = this.deps.now?.() ?? new Date();
    if (this.cached && now.getTime() - this.cached.at < CACHE_MS) return this.cached.data;

    const today = localNow(now, this.deps.timeZone).date;
    const unavailable: BoardData["unavailable"] = [];
    const through = addDays(today, EVENTS_AHEAD_DAYS);
    const [tasks, events, laterProposed] = await Promise.all([
      this.deps.tasks.listOpen().catch((err: unknown): StoredTask[] => {
        this.deps.log.error("board.tasks_unavailable", { error: errorKind(err) });
        unavailable.push("tasks");
        return [];
      }),
      this.deps.calendar
        .listBetween(addDays(today, -EVENTS_BACK_DAYS), through)
        .catch((err: unknown): StoredEvent[] => {
          this.deps.log.error("board.calendar_unavailable", { error: errorKind(err) });
          unavailable.push("calendar");
          return [];
        }),
      // Not worth marking the calendar unavailable for: these show again once they're within the window.
      this.deps.calendar.listProposedAfter(through).catch((err: unknown): StoredEvent[] => {
        this.deps.log.warn("board.later_proposed_unavailable", { error: errorKind(err) });
        return [];
      }),
    ]);
    const seen = new Set(events.map((e) => e.id));
    events.push(...laterProposed.filter((e) => !seen.has(e.id)));
    const extras = this.deps.extras
      ? await this.deps.extras().catch((err: unknown) => {
          this.deps.log.warn("board.extras_unavailable", { error: errorKind(err) });
          return null;
        })
      : null;
    const data = buildBoardData(tasks, events, now, this.deps.timeZone, unavailable.sort(), extras);
    // A partial board isn't cached, so the next refresh tries again.
    if (unavailable.length === 0) this.cached = { at: now.getTime(), data };
    return data;
  }
}
