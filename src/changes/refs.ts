import { PROJECTS, type CalendarStore, type ListedItem, type StoredEvent, type StoredTask, type TaskStore } from "../integrations/types.js";
import { errorKind, type Logger } from "../log.js";
import { addDays } from "../time.js";
import type { RefTarget } from "./engine.js";

/**
 * Short refs for items listed to Claude (E1, E2 for events; T1, T2 for
 * tasks), numbered in the order given. Claude only ever sees the refs; the
 * real IDs stay with the caller, which maps an answer's refs back and drops
 * any it didn't list. Used by the email job and the board's spoken changes.
 */
export function withRefs<T extends { kind: "task" | "event" }>(items: T[]): (T & { ref: string })[] {
  let events = 0;
  let tasks = 0;
  return items.map((item) => ({ ...item, ref: item.kind === "event" ? `E${++events}` : `T${++tasks}` }));
}

/** How far ahead the board looks for an item a spoken change may mean (#80): about six weeks. */
export const CANDIDATE_DAYS_AHEAD = 42;
/** Overdue tasks from up to this many days back are listed too. */
export const CANDIDATE_TASK_DAYS_BACK = 14;
/** At most this many items are listed, soonest first, so the prompt stays small. */
export const MAX_CANDIDATES = 120;

/** A listed candidate: what Claude sees, and the real ID it maps back to. */
export interface Candidate extends RefTarget {
  ref: string;
  date: string | null;
  time: string | null;
}

/**
 * What a change said on the board may be about: every event from today to
 * CANDIDATE_DAYS_AHEAD ahead, and every open task in the family's projects
 * (not Shopping) due in that window, a little overdue, or with no date.
 * Anyone's items, not just the service's: a person's own edit on the board
 * may change any item (CLAUDE.md). Soonest first; undated tasks last.
 * Never throws: a store that can't be read lists nothing, and that's logged.
 */
export async function boardCandidates(deps: {
  tasks: TaskStore;
  calendar: CalendarStore;
  today: string;
  log: Logger;
}): Promise<{ listed: ListedItem[]; byRef: Map<string, Candidate> }> {
  const { today, log } = deps;
  const until = addDays(today, CANDIDATE_DAYS_AHEAD);
  const [tasks, events] = await Promise.all([
    deps.tasks.listOpen().catch((err: unknown): StoredTask[] => {
      log.warn("capture.candidates_failed", { kind: "task", error: errorKind(err) });
      return [];
    }),
    deps.calendar.listBetween(today, until).catch((err: unknown): StoredEvent[] => {
      log.warn("capture.candidates_failed", { kind: "event", error: errorKind(err) });
      return [];
    }),
  ]);
  const from = addDays(today, -CANDIDATE_TASK_DAYS_BACK);
  const items = [
    ...events.map((e) => ({ kind: "event" as const, id: e.id, title: e.title, date: e.date, time: e.startTime })),
    ...tasks
      .filter((t) => (PROJECTS as readonly string[]).includes(t.project) && t.project !== "Shopping")
      .filter((t) => t.dueDate === null || (t.dueDate >= from && t.dueDate <= until))
      .map((t) => ({ kind: "task" as const, id: t.id, title: t.title, date: t.dueDate, time: null })),
  ]
    .sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999") || (a.time ?? "").localeCompare(b.time ?? ""))
    .slice(0, MAX_CANDIDATES);
  const listed = withRefs(items);
  return {
    listed: listed.map(({ ref, kind, title, date, time }) => ({ ref, kind, title, date, time })),
    byRef: new Map(listed.map((c) => [c.ref, c])),
  };
}
