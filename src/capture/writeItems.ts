import { abortable, DeadlineError } from "../abort.js";
import { eventEntry, taskEntry, type ActivityEntry, type ActivitySource } from "../activity/log.js";
import type { ExtractedEvent, ExtractedTask, Extraction, ProposedEvent, ProposedTask } from "../domain/types.js";
import { duplicateKey } from "../email/helpers.js";
import type { CalendarStore, StoredEvent, StoredTask, TaskStore } from "../integrations/types.js";
import { withAssumption, withCheckReason, withCheckReasonText } from "./confidence.js";
import { normaliseTask } from "./service.js";

/**
 * Writes extracted tasks and events, skipping any already on the board.
 * Shared by the email job and /share.
 *
 * - Duplicates (same kind, normalised title and date) are skipped, and new
 *   keys are added to `dedupKeys` so later writes see them.
 * - A prep task waits for its event (`forEvent`) and records the event's ID.
 *   It is Proposed whenever its event is. A linked event (a later pick-up,
 *   see changes/routine.ts) does the same.
 * - What Claude assumed is added to the notes.
 * - An event in `matched` is already on the board under another title
 *   (changes/match.ts): it isn't written, and its prep tasks and linked
 *   events link to the existing one.
 * - Each write is aborted at `signal`.
 * - At most WRITE_CONCURRENCY writes to each store run at once (#117): a
 *   16-event PDF all at once got Google Calendar's "too many requests".
 *   Waiting for a parent event's ID happens outside the limit, so a linked
 *   event or prep task never holds a slot its parent needs.
 */

/** How many writes to each store (calendar, Todoist) may run at once. */
export const WRITE_CONCURRENCY = 4;

/**
 * Runs at most `max` jobs at once, in the order given. A job whose turn
 * comes after `signal` has aborted isn't started.
 */
export function limiter(max: number, signal?: AbortSignal) {
  let running = 0;
  const queue: (() => void)[] = [];
  const next = () => {
    running--;
    queue.shift()?.();
  };
  return <T>(job: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const start = () => {
        running++;
        if (signal?.aborted) {
          reject(new DeadlineError());
          next();
          return;
        }
        job().then(resolve, reject).finally(next);
      };
      if (running < max) start();
      else queue.push(start);
    });
}

export interface WriteItemsOptions {
  extraction: Pick<Extraction, "tasks" | "events">;
  tasks: TaskStore;
  calendar: CalendarStore;
  signal: AbortSignal;
  dedupKeys: Set<string>;
  /** Events (by position) already on the board: the existing event's ID, or null if unsure which. Not written. */
  matched?: ReadonlyMap<number, string | null>;
  /** Whether an item goes in as Proposed (see `needsConfirming`). */
  proposed: (item: ExtractedTask | ExtractedEvent) => boolean;
  /** Why an item that's Proposed needs a check, for its "Why check: …" line (see `whyCheckFor`). */
  whyCheck?: (item: ExtractedTask | ExtractedEvent, kind: "task" | "event") => string | null;
  /** The full notes for a task (Claude's note plus where it came from). */
  taskNotes: (task: ExtractedTask) => string;
  /** The full details for an event. */
  eventDetails: (event: ExtractedEvent) => string;
}

export interface WriteItemsResult {
  /** Items that weren't duplicates, and whether each was saved. */
  tasks: { item: ExtractedTask; ok: boolean; proposed: boolean; stored: StoredTask | null }[];
  events: { item: ExtractedEvent; ok: boolean; proposed: boolean; stored: StoredEvent | null }[];
  duplicates: number;
  errors: unknown[];
}

export async function writeItems(o: WriteItemsOptions): Promise<WriteItemsResult> {
  let duplicates = 0;
  const fresh = (key: string) => {
    if (o.dedupKeys.has(key)) {
      duplicates++;
      return false;
    }
    o.dedupKeys.add(key);
    return true;
  };

  // Events keep their position (null for a duplicate), so `forEvent` still finds the right one.
  const events = o.extraction.events.map((e, i) => (!o.matched?.has(i) && fresh(duplicateKey("event", e.title, e.date)) ? e : null));
  /** The ID of an existing event a new item points at, if its event was matched. */
  const matchedId = (p: number | null | undefined) => (p === null || p === undefined ? undefined : (o.matched?.get(p) ?? undefined));
  const tasks = o.extraction.tasks.map(normaliseTask).filter((t) => fresh(duplicateKey("task", t.title, t.dueDate)));

  // A linked event points at an ordinary one (planRoutineChanges makes sure), so one level is enough.
  const parentOf = (e: ExtractedEvent | null) => {
    const p = e?.forEvent ?? null;
    return p !== null && events[p] && (events[p]!.forEvent ?? null) === null ? p : null;
  };
  const ownProposed = events.map((e) => (e ? o.proposed(e) : false));
  const eventProposed = events.map((e, i) => {
    const p = parentOf(e);
    return ownProposed[i]! || (p !== null && ownProposed[p] === true);
  });
  const calendarSlot = limiter(WRITE_CONCURRENCY, o.signal);
  const taskSlot = limiter(WRITE_CONCURRENCY, o.signal);
  const taskProposed = tasks.map((t) => o.proposed(t) || (t.forEvent !== null && eventProposed[t.forEvent] === true));
  const writeEvent = (e: ExtractedEvent, i: number, forEventId?: string) => {
    const event: ProposedEvent = {
      title: e.title,
      date: e.date,
      ...(e.lastDate ? { lastDate: e.lastDate } : {}),
      startTime: e.startTime,
      endTime: e.endTime,
      location: e.location,
      about: e.about,
      details: withCheckReason(withAssumption(o.eventDetails(e), e.assumed), eventProposed[i]! ? (o.whyCheck?.(e, "event") ?? null) : null),
    };
    return abortable(calendarSlot(() => o.calendar.add(event, { proposed: eventProposed[i]!, signal: o.signal, forEventId })), o.signal);
  };
  const eventWrites: (Promise<StoredEvent> | null)[] = events.map((e, i) => (e && parentOf(e) === null ? writeEvent(e, i, matchedId(e.forEvent)) : null));
  events.forEach((e, i) => {
    const p = parentOf(e);
    if (!e || p === null) return;
    const parent = eventWrites[p];
    eventWrites[i] = (async () => writeEvent(e, i, parent ? await parent.then((s) => s.id, () => undefined) : undefined))();
  });
  const taskWrites = tasks.map(async (t, i) => {
    const eventWrite = t.forEvent !== null ? eventWrites[t.forEvent] : null;
    const forEventId = matchedId(t.forEvent) ?? (eventWrite ? await eventWrite.then((s) => s.id, () => undefined) : undefined);
    const task: ProposedTask = {
      title: t.title,
      dueDate: t.dueDate,
      project: t.project,
      about: t.about,
      assignee: t.assignee,
      notes: withCheckReasonText(withAssumption(o.taskNotes(t), t.assumed), taskProposed[i]! ? (o.whyCheck?.(t, "task") ?? null) : null),
    };
    return abortable(taskSlot(() => o.tasks.add(task, { proposed: taskProposed[i]!, signal: o.signal, forEventId })), o.signal);
  });

  const [taskResults, eventResults] = await Promise.all([
    Promise.allSettled(taskWrites),
    Promise.allSettled(eventWrites.filter((w): w is Promise<StoredEvent> => w !== null)),
  ]);
  const written = events.flatMap((e, i) => (e ? [{ e, proposed: eventProposed[i]! }] : []));

  return {
    tasks: tasks.map((item, i) => {
      const r = taskResults[i]!;
      return { item, ok: r.status === "fulfilled", proposed: taskProposed[i]!, stored: r.status === "fulfilled" ? r.value : null };
    }),
    events: written.map(({ e: item, proposed }, i) => {
      const r = eventResults[i]!;
      return { item, ok: r.status === "fulfilled", proposed, stored: r.status === "fulfilled" ? r.value : null };
    }),
    duplicates,
    errors: [...taskResults, ...eventResults].flatMap((r) => (r.status === "rejected" ? [r.reason] : [])),
  };
}

/**
 * An activity record for each item that was saved: "added", or "proposed"
 * if it's waiting for a person.
 *
 * With `failed`, also a "failed" record for each item that couldn't be
 * saved, so the Inbox can say so (#117). It has no ID (there's no item), only
 * the title and where it would have gone. /share asks for these; the email
 * job doesn't, because it tries the whole email again on its next run.
 */
export function activityFor(
  result: Pick<WriteItemsResult, "tasks" | "events">,
  source: ActivitySource,
  options: { failed?: boolean } = {},
): ActivityEntry[] {
  const action = (proposed: boolean) => (proposed ? "proposed" : "added");
  const failed = options.failed === true;
  return [
    ...result.events.flatMap((e) =>
      e.stored
        ? [eventEntry(action(e.proposed), e.stored, source)]
        : failed
          ? [eventEntry("failed", { id: "", ...e.item }, source)]
          : [],
    ),
    ...result.tasks.flatMap((t) =>
      t.stored
        ? [taskEntry(action(t.proposed), t.stored, source)]
        : failed
          ? [taskEntry("failed", { id: "", title: t.item.title, project: t.item.project, dueDate: t.item.dueDate }, source)]
          : [],
    ),
  ];
}
