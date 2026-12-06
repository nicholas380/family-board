import type { Heartbeat } from "../email/heartbeat.js";
import { retryMessages } from "../email/retry.js";
import type { IsoDate } from "../domain/types.js";
import type { RawEvent } from "../integrations/calendarAdmin.js";
import { MAX_LOOKBACK_DAYS } from "../integrations/gmail.js";
import type { TodoistAdmin } from "../integrations/todoistAdmin.js";
import { PROJECTS, type GmailReader, type ProcessedStore } from "../integrations/types.js";
import { addDays, daysBetween, localNow } from "../time.js";

/**
 * Empties what testing left behind, for a clean run before go-live
 * (`npm run reset-test-data`; see docs/calendar-import.md, "Clean run").
 * Run by hand; the service's automated jobs never get any of this.
 *
 * - calendar: every event in the Family calendar (a series once, by its master).
 * - todoist: every open task in Home, Kids, Admin and Shopping. Projects,
 *   labels and filters stay.
 * - state: the activity log and heartbeat are emptied; board state loses its
 *   content (claims, notes, Seen marks, undo records) and keeps the paired
 *   screens and sign-in data.
 * - email: the processed markers of Family Inbox mail from `since` are
 *   cleared, so a manual run with ?lookbackDays reads it again. No mail is
 *   touched (Gmail access is read-only).
 *
 * Dry run unless `apply`. Every line it prints is counts and key names only:
 * never a title, subject or other text.
 */

export const PARTS = ["calendar", "todoist", "state", "email"] as const;
export type Part = (typeof PARTS)[number];

/** The calendar the script will empty, by its name in Google Calendar. */
export const FAMILY_CALENDAR_NAME = "Family";

/** Board state that must survive: the paired screens, the sign-in checks and connected ChatGPTs. */
export const BOARD_KEEP_KEYS = ["sessions", "lastUsedStep", "failures", "adminGrants", "oauthCodes", "oauthGrants"] as const;
/** Board state made by using the board: cleared. */
export const BOARD_CLEAR_KEYS = [
  "recentlyCompleted",
  "recentlyConfirmed",
  "recentlyDismissed",
  "recentlyDeleted",
  "claims",
  "notes",
  "inboxSeen",
  "suggestionsDone",
  "pendingChanges",
  "recentChanges",
  "recentAbout",
  "recentMoves",
  "recentConversions",
  "pendingAdds",
] as const;

/** A JSON object in the state bucket, written only if unchanged since it was read (GcsJsonObject). */
export interface JsonStore<T> {
  load(): Promise<{ value: T; generation: string }>;
  save(value: T, generation: string): Promise<string | null>;
}

export interface ResetCalendar {
  calendarName(): Promise<string | null>;
  listAll(): Promise<Pick<RawEvent, "id" | "recurringEventId">[]>;
  deleteEvent(id: string): Promise<void>;
}

export interface ResetDeps {
  calendar?: { id: string; admin: ResetCalendar };
  todoist?: TodoistAdmin;
  state?: {
    board: JsonStore<Record<string, unknown>>;
    activity: JsonStore<unknown[]>;
    heartbeat: JsonStore<Heartbeat>;
  };
  email?: { gmail: Pick<GmailReader, "listNew">; processed: ProcessedStore };
}

export interface ResetOptions {
  parts: ReadonlySet<Part>;
  apply: boolean;
  /** Clear email markers from this date (Europe/London), inclusive. */
  since: IsoDate;
  /** Today in Europe/London. */
  today: IsoDate;
  timeZone: string;
}

export interface Io {
  print(line: string): void;
  ask(question: string): Promise<string>;
}

/** A reason not to go on: printed as it is, so it must never carry item text. */
export class ResetRefused extends Error {
  override name = "ResetRefused";
}

export const PAUSE_WARNING =
  "Pause family-board-email and family-board-heartbeat first (gcloud scheduler jobs pause …). This script can't check.";

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

export const USAGE = [
  "Usage: npm run reset-test-data [-- --apply] [--only calendar|todoist|state|email ...] [--since YYYY-MM-DD]",
  `Dry run unless --apply. --since defaults to ${MAX_LOOKBACK_DAYS} days ago, the widest the email job can re-read.`,
];

export function parseArgs(argv: string[], today: IsoDate): ResetOptions | { error: string } {
  const only = new Set<Part>();
  let apply = false;
  let since: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--apply") apply = true;
    else if (a === "--only" || a === "--since") {
      const v = argv[++i];
      if (v === undefined) return { error: `${a} needs a value` };
      if (a === "--since") since = v;
      else if ((PARTS as readonly string[]).includes(v)) only.add(v as Part);
      else return { error: `--only takes ${PARTS.join(", ")}` };
    } else return { error: `Unknown argument` };
  }
  const earliest = addDays(today, -MAX_LOOKBACK_DAYS);
  since ??= earliest;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || Number.isNaN(Date.parse(`${since}T00:00:00Z`)) || addDays(since, 0) !== since) {
    return { error: "--since must be a date, YYYY-MM-DD" };
  }
  if (since > today) return { error: "--since can't be in the future" };
  if (since < earliest) {
    return { error: `--since can't be before ${earliest}: the email job re-reads at most ${MAX_LOOKBACK_DAYS} days` };
  }
  return { parts: only.size > 0 ? only : new Set(PARTS), apply, since, today, timeZone: "Europe/London" };
}

/** The ?lookbackDays for the email run after a reset from `since`: covers it, within the job's cap. */
export function lookbackDaysFor(since: IsoDate, today: IsoDate): number {
  return Math.min(MAX_LOOKBACK_DAYS, daysBetween(since, today) + 1);
}

// ---------------------------------------------------------------------------
// Plans: what would go, as ids and counts
// ---------------------------------------------------------------------------

interface CalendarPlan {
  eventIds: string[];
  series: number;
}
interface TodoistPlan {
  byProject: { name: string; tasks: number }[];
  /** Top-level tasks: deleting one deletes its subtasks. */
  deleteIds: string[];
  total: number;
}
interface StatePlan {
  clear: { key: string; entries: number }[];
  keep: string[];
  activityRecords: number;
}
interface EmailPlan {
  messageIds: string[];
  withMarker: number;
  lookbackDays: number;
}

export async function planCalendar(cal: NonNullable<ResetDeps["calendar"]>): Promise<CalendarPlan> {
  if (cal.id.trim().toLowerCase() === "primary") throw new ResetRefused("GOOGLE_CALENDAR_ID is \"primary\", not the Family calendar. Nothing changed.");
  const name = await cal.admin.calendarName();
  if (name?.trim().toLowerCase() !== FAMILY_CALENDAR_NAME.toLowerCase()) {
    throw new ResetRefused(`GOOGLE_CALENDAR_ID isn't the calendar called "${FAMILY_CALENDAR_NAME}". Nothing changed.`);
  }
  const events = await cal.admin.listAll();
  const masters = new Set(events.filter((e) => !e.recurringEventId).map((e) => e.id));
  // A changed instance of a series goes with its master; one whose master isn't listed is deleted on its own.
  const eventIds = events.filter((e) => !e.recurringEventId || !masters.has(e.recurringEventId)).map((e) => e.id);
  const series = new Set(events.filter((e) => e.recurringEventId && masters.has(e.recurringEventId)).map((e) => e.recurringEventId)).size;
  return { eventIds, series };
}

export async function planTodoist(todoist: TodoistAdmin): Promise<TodoistPlan> {
  const projects = await todoist.listProjects();
  const key = (s: string) => s.trim().toLowerCase();
  const found = PROJECTS.map((name) => ({ name, project: projects.find((p) => key(p.name) === key(name)) }));
  const missing = found.filter((f) => !f.project).map((f) => f.name);
  if (missing.length > 0) throw new ResetRefused(`Todoist projects not found: ${missing.join(", ")}. Nothing changed.`);

  const byProject: TodoistPlan["byProject"] = [];
  const deleteIds: string[] = [];
  let total = 0;
  for (const { name, project } of found) {
    const tasks = await todoist.listTasks(project!.id);
    const ids = new Set(tasks.map((t) => t.id));
    byProject.push({ name, tasks: tasks.length });
    total += tasks.length;
    deleteIds.push(...tasks.filter((t) => t.parentId === null || !ids.has(t.parentId)).map((t) => t.id));
  }
  return { byProject, deleteIds, total };
}

export async function planState(state: NonNullable<ResetDeps["state"]>): Promise<StatePlan> {
  const { value: board } = await state.board.load();
  const clearSet = new Set<string>(BOARD_CLEAR_KEYS);
  const clear = BOARD_CLEAR_KEYS.map((key) => ({ key, entries: entriesIn(board[key]) }));
  // Anything not known to be content stays, including keys added after this script.
  const keep = [...new Set([...BOARD_KEEP_KEYS, ...Object.keys(board).filter((k) => !clearSet.has(k))])];
  const { value: activity } = await state.activity.load();
  return { clear, keep, activityRecords: activity.length };
}

export async function planEmail(email: NonNullable<ResetDeps["email"]>, options: ResetOptions): Promise<EmailPlan> {
  const lookbackDays = lookbackDaysFor(options.since, options.today);
  const listed = await email.gmail.listNew({ lookbackDays });
  const messageIds = listed.filter((m) => localNow(m.receivedAt, options.timeZone).date >= options.since).map((m) => m.id);
  const { state } = await email.processed.load();
  const withMarker = messageIds.filter((id) => id in state.processed || id in state.failures).length;
  return { messageIds, withMarker, lookbackDays };
}

function entriesIn(v: unknown): number {
  if (Array.isArray(v)) return v.length;
  if (v && typeof v === "object") return Object.keys(v).length;
  return 0;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/** Returns true if it finished (a dry run, or an apply that went through). */
export async function runReset(deps: ResetDeps, options: ResetOptions, io: Io): Promise<boolean> {
  io.print(`WARNING: ${PAUSE_WARNING}`);
  io.print(options.apply ? "Mode: APPLY (asks before changing anything)" : "Mode: dry run (changes nothing)");
  io.print("");

  const want = (p: Part) => options.parts.has(p);
  const need = <T>(p: Part, dep: T | undefined): T => {
    if (dep === undefined) throw new ResetRefused(`Settings for ${p} are missing. Nothing changed.`);
    return dep;
  };

  // Every plan is made, and every refusal raised, before anything is changed.
  const calendar = want("calendar") ? await planCalendar(need("calendar", deps.calendar)) : null;
  const todoist = want("todoist") ? await planTodoist(need("todoist", deps.todoist)) : null;
  const state = want("state") ? await planState(need("state", deps.state)) : null;
  const email = want("email") ? await planEmail(need("email", deps.email), options) : null;

  let total = 0;
  if (calendar) {
    io.print(`Calendar: ${calendar.eventIds.length} events to delete (repeating series counted once; ${calendar.series} series have changed instances, which go with them).`);
    total += calendar.eventIds.length;
  }
  if (todoist) {
    io.print(`Todoist: ${todoist.total} open tasks to delete (${todoist.byProject.map((p) => `${p.name} ${p.tasks}`).join(", ")}). Projects, labels and filters stay.`);
    total += todoist.total;
  }
  if (state) {
    const entries = state.clear.reduce((n, c) => n + c.entries, 0);
    io.print(`State: activity log ${state.activityRecords} records to empty; heartbeat reset.`);
    io.print(`  Board state, clearing: ${state.clear.map((c) => `${c.key} (${c.entries})`).join(", ")}`);
    io.print(`  Board state, keeping: ${state.keep.join(", ")}`);
    total += state.activityRecords + entries;
  }
  if (email) {
    io.print(`Email: ${email.messageIds.length} messages in the Family Inbox labels from ${options.since} would be read again (${email.withMarker} have a processed marker to clear).`);
    io.print(`  That's about ${email.messageIds.length} Claude requests on the email run. No email is deleted or moved.`);
    io.print(`  Afterwards, trigger one email run with ?lookbackDays=${email.lookbackDays}.`);
    total += email.messageIds.length;
  }
  io.print("");

  if (!options.apply) {
    io.print(`Total: ${total}. Dry run: nothing changed. Run again with --apply to do it.`);
    return true;
  }

  const answer = (await io.ask(`Total: ${total}. Type ${total} to go ahead, anything else to stop: `)).trim();
  if (answer !== String(total)) {
    io.print("That didn't match. Nothing changed.");
    return false;
  }

  if (calendar) {
    const admin = deps.calendar!.admin;
    let done = 0;
    for (const id of calendar.eventIds) {
      await admin.deleteEvent(id);
      done++;
      if (done % 25 === 0 && done < calendar.eventIds.length) io.print(`  calendar: ${done} of ${calendar.eventIds.length}…`);
    }
    io.print(`Calendar: deleted ${done} events.`);
  }
  if (todoist) {
    for (const id of todoist.deleteIds) await deps.todoist!.deleteTask(id);
    io.print(`Todoist: deleted ${todoist.total} tasks.`);
  }
  if (state) {
    const s = deps.state!;
    await overwrite(s.board, (board) => {
      const next = { ...board };
      for (const key of BOARD_CLEAR_KEYS) delete next[key];
      return next;
    });
    await overwrite(s.activity, () => []);
    await overwrite(s.heartbeat, () => ({ lastSuccessAt: null, alertedFor: null }));
    io.print("State: activity log emptied, heartbeat reset, board content cleared (screens stay paired).");
  }
  if (email) {
    const { forgotten } = email.messageIds.length > 0 ? await retryMessages(deps.email!.processed, email.messageIds) : { forgotten: [] };
    io.print(`Email: cleared ${forgotten.length} processed markers. Trigger one email run with ?lookbackDays=${email.lookbackDays}.`);
  }
  return true;
}

/** Read-modify-write with the generation check, trying again if something saved in between. */
async function overwrite<T>(store: JsonStore<T>, change: (value: T) => T, attempts = 5): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    const { value, generation } = await store.load();
    if ((await store.save(change(value), generation)) !== null) return;
  }
  throw new ResetRefused("The state bucket kept changing. Is a scheduler still running? Pause it and try again.");
}
