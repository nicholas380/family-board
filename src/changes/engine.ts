import { eventEntry, fromTo, taskEntry, type ActivityChange, type ActivityEntry, type ActivitySource, type ChangeField } from "../activity/log.js";
import { abortable } from "../abort.js";
import type { EmailExtraction, ExtractedEvent, ItemChanges, ProposedEvent } from "../domain/types.js";
import { duplicateKey, oneLine } from "../email/helpers.js";
import { parse, withoutUntrustedLineText } from "../integrations/eventDescription.js";
import { endTimeFor } from "../integrations/googleCalendar.js";
import type { CalendarStore, StoredEvent, StoredTask, TaskStore } from "../integrations/types.js";
import type { Logger } from "../log.js";
import { addDays, daysBetween } from "../time.js";
import { asLinkedEvent, routineNote, wantsLinkedEvent, withNoteOnTop } from "./routine.js";

/**
 * The change engine: applies the updates, cancellations and routine changes
 * Claude proposed for items already on the board. Used by the email job,
 * /share and a person's own change on the wall board (source "board");
 * voice will come here too.
 *
 * Claude only ever sees opaque refs (E1, T1). Everything here is decided in
 * code, never on the model's say-so:
 * - The ref must be one we gave out, and the item, fetched fresh, must carry
 *   the service's marker. Otherwise nothing changes and a "Check:" task is
 *   added for a person.
 * - An untrusted sender can't change anything: every request becomes a
 *   "Check:" task.
 * - From a trusted source, an update keeps the item's Proposed state as it
 *   is, unless its date moves: then it's Proposed again, so someone sees it
 *   (decision 2 in #65). It also clears a stale "Sender isn't on the trusted
 *   list" line from where the item came from.
 * - Who may change what depends on the source (`mayChange`): email and
 *   share only Family Board's own items; the board, a signed-in person's own
 *   edit, any item (CLAUDE.md, approved 24 Nov 2026). A board change goes
 *   through `editOnBoard`, so a person's item keeps its owner, and every
 *   item keeps its Proposed state: moving a Proposed item doesn't confirm
 *   it, and a confirmed one isn't sent back.
 * - Changes are reversible: a history line says what the item was before.
 *   Cancelling renames the event and completes (never deletes) its prep
 *   tasks, and renames its linked events. Nothing is ever deleted.
 */

export const CANCELLED_PREFIX = "Cancelled: ";

/**
 * Where a change came from. It words the history lines: "Changed by email …",
 * "Changed by share …", "Changed on the board (Kitchen) …".
 */
export type ChangeSource = "email" | "share" | "board";

/** How a "Check:" title says where the request came from. */
const SAYS: Record<ChangeSource, string> = { email: "email says", share: "shared file says", board: "the board says" };

/**
 * Whether a change from this source may touch this item. The automated jobs
 * (email, share) only change what Family Board made; a person's own change
 * on the board may change anything (CLAUDE.md). Nothing else decides this.
 */
export function mayChange(source: ChangeSource, item: { createdByService: boolean }): boolean {
  switch (source) {
    case "board":
      return true;
    case "email":
    case "share":
      return item.createdByService;
  }
}

/** The start of a history line: "Changed by email 2026-11-24", "Changed on the board (Kitchen) 2026-11-24". */
function changedBy(ctx: Pick<ApplyChangesContext, "source" | "by" | "today">): string {
  return ctx.source === "board" ? `Changed on the board (${ctx.by ?? "someone"}) ${ctx.today}` : `Changed by ${ctx.source} ${ctx.today}`;
}

export interface RefTarget {
  kind: "task" | "event";
  id: string;
  title: string;
}

export interface ChangeCounts {
  updated: number;
  cancelled: number;
  /** Prep tasks moved because their event moved. */
  tasksMoved: number;
  /** Prep tasks completed because their event was cancelled. */
  tasksCompleted: number;
  /** Linked events (later pick-ups) added for an event already on the board. */
  linkedAdded: number;
  /** Linked events moved or cancelled because their main event was. */
  linkedMoved: number;
  linkedCancelled: number;
  /** "Check:" tasks added instead of a change. */
  checks: number;
}

export interface ApplyChangesResult extends ChangeCounts {
  /** One record per item added or changed, for the activity log. */
  activity: ActivityEntry[];
  /** Linked events added, so later messages in the same run can refer to them. */
  added: StoredEvent[];
}

export interface ApplyChangesContext {
  source: ChangeSource;
  /** Board: who made the change (the screen's name), for the history line. */
  by?: string;
  extraction: Pick<EmailExtraction, "updates" | "cancellations">;
  /** Routine changes at a set time for events already on the board (see changes/routine.ts). */
  routine?: (ExtractedEvent & { forRef: string })[];
  refs: ReadonlyMap<string, RefTarget>;
  trusted: boolean;
  /** The title of a "Check:" task when a ref is unknown, e.g. `an item from "Trip letter"`. */
  unknownItem: string;
  /** For the activity log. */
  activitySource: ActivitySource;
  /** Today in the family's timezone, YYYY-MM-DD, for the history lines. */
  today: string;
  tasks: TaskStore;
  calendar: CalendarStore;
  /** Adds a Proposed "Check:" task in Admin (skipping duplicates). */
  addCheck: (title: string, why: string) => Promise<void>;
  /** Every item on the board, for not adding a linked event twice. New keys are added. */
  dedupKeys: Set<string>;
  /** Whether a new linked event needs confirming (see `needsConfirming`). It's also Proposed if its main event is. */
  proposed: (item: ExtractedEvent) => boolean;
  /** The full details for a new linked event (its details plus where it came from). */
  eventDetails: (event: ExtractedEvent) => string;
  signal?: AbortSignal;
  log: Logger;
  /** For logs: the message's short hash, if there is one. */
  msg?: string;
}

type Refusal = "untrusted" | "unknown-ref" | "not-ours" | "gone" | "not-event";

const WHY: Record<Refusal, string> = {
  untrusted: "the sender isn't on the trusted list",
  "unknown-ref": "Family Board couldn't tell which item it means",
  "not-ours": "the item was added by a person, so Family Board leaves it alone",
  gone: "the item has been completed or removed since",
  "not-event": "a time change can only go with an event, not a task",
};

const NO_CHANGES: ItemChanges = {
  title: null, date: null, startTime: null, endTime: null, location: null, details: null, dueDate: null,
};

export async function applyChanges(ctx: ApplyChangesContext): Promise<ApplyChangesResult> {
  const counts: ChangeCounts = {
    updated: 0, cancelled: 0, tasksMoved: 0, tasksCompleted: 0,
    linkedAdded: 0, linkedMoved: 0, linkedCancelled: 0, checks: 0,
  };
  const activity: ActivityEntry[] = [];
  const added: StoredEvent[] = [];
  const source = ctx.activitySource;
  const msg = ctx.msg ? { msg: ctx.msg } : {};
  const logApplied = (ref: string, action: string, outcome: string) =>
    ctx.log.info(`${ctx.source}.change_applied`, { ...msg, ref, action, outcome });

  let openTasks: StoredTask[] | null = null;
  const prepTasksFor = async (eventId: string) => {
    openTasks ??= await ctx.tasks.listOpen();
    return prepTasksOf(openTasks, eventId);
  };
  const linkedEventsFor = (main: StoredEvent) => linkedEventsOf(ctx.calendar, main);

  const refuse = async (ref: string, why: Refusal, title: string, reason: string) => {
    await ctx.addCheck(truncate(`Check: ${title}: ${SAYS[ctx.source]} ${oneLine(reason)}`, 200), WHY[why]);
    counts.checks++;
    ctx.log.info(`${ctx.source}.change_refused`, { ...msg, ref, why });
  };

  /** The fresh item for a ref, or why it can't be changed. */
  const resolve = async (ref: string): Promise<
    | { ok: true; target: RefTarget; event?: StoredEvent; task?: StoredTask }
    | { ok: false; why: Refusal; title: string }
  > => {
    const target = ctx.refs.get(ref);
    if (!ctx.trusted) return { ok: false, why: "untrusted", title: target?.title ?? ctx.unknownItem };
    if (!target) return { ok: false, why: "unknown-ref", title: ctx.unknownItem };
    if (target.kind === "event") {
      const event = await ctx.calendar.get(target.id);
      if (!event) return { ok: false, why: "gone", title: target.title };
      if (!mayChange(ctx.source, event)) return { ok: false, why: "not-ours", title: event.title };
      return { ok: true, target, event };
    }
    const task = await ctx.tasks.get(target.id);
    if (!task) return { ok: false, why: "gone", title: target.title };
    if (!mayChange(ctx.source, task)) return { ok: false, why: "not-ours", title: task.title };
    return { ok: true, target, task };
  };

  /** Applies an update to a fresh event, then moves its prep tasks and linked events with it. */
  const updateAndFollow = async (e: StoredEvent, changes: ItemChanges, reasonText: string): Promise<boolean> => {
    const reason = oneLine(reasonText);
    const done = await updateEvent(ctx, e, changes, reasonText);
    if (!done) return false;
    activity.push({ ...eventEntry("changed", done.event, source), change: done.change, reason });
    if (done.days === 0) return true;
    // From email or share a moved item goes back to Proposed for a person to see; on the board, a person just moved it.
    const followerProposed = (current: boolean) => (ctx.source === "board" ? current : true);
    for (const t of await prepTasksFor(e.id)) {
      if (!t.dueDate) continue;
      const after = await ctx.tasks.update(
        t.id,
        {
          dueDate: addDays(t.dueDate, done.days),
          notes: withHistory(t.notes, `${changedBy(ctx)}: was due ${t.dueDate} (its event moved).`),
        },
        { proposed: followerProposed(t.proposed) },
      );
      activity.push({
        ...taskEntry("changed", { ...after, forEventId: after.forEventId ?? e.id }, source),
        change: { dueDate: fromTo("dueDate", t.dueDate, after.dueDate) },
        reason,
      });
      counts.tasksMoved++;
    }
    for (const l of await linkedEventsFor(e)) {
      const date = addDays(l.date, done.days);
      const history = `${changedBy(ctx)}: was date ${l.date} (its event moved).`;
      const after = await ctx.calendar.update(
        l.id,
        { ...eventFields(l), date, details: paragraphs(parse(l.details).details, history) },
        { proposed: followerProposed(l.proposed) },
      );
      activity.push({ ...eventEntry("changed", after, source), change: { date: fromTo("date", l.date, date) }, reason });
      counts.linkedMoved++;
    }
    return true;
  };

  // Routine changes first, so each is judged against its event as it was
  // before this letter: a trip given a start time below is still a trip.
  for (const routine of ctx.routine ?? []) {
    const ref = routine.forRef;
    const found = await resolve(ref);
    if (!found.ok || !found.event) {
      const why = found.ok ? "not-event" : found.why;
      await refuse(ref, why, found.ok ? found.target.title : found.title, routine.title);
      continue;
    }
    const main = found.event;
    // Already on the board (the same letter by email and by share): nothing to do.
    const key = duplicateKey("event", routine.title, routine.date);
    const alreadyLinked = (await ctx.calendar.listLinked(main.id)).some((l) => duplicateKey("event", l.title, l.date) === key);
    if (ctx.dedupKeys.has(key) || alreadyLinked) {
      logApplied(ref, "routine", "no-change");
      continue;
    }
    if (routine.startTime && wantsLinkedEvent(main)) {
      const linked = asLinkedEvent(routine);
      ctx.dedupKeys.add(key);
      const stored = await abortable(
        ctx.calendar.add(
          {
            title: linked.title,
            date: linked.date,
            startTime: linked.startTime,
            endTime: linked.endTime,
            location: linked.location,
            about: linked.about ?? main.about,
            details: ctx.eventDetails(linked),
          },
          { proposed: ctx.proposed(linked) || main.proposed, signal: ctx.signal, forEventId: main.id },
        ),
        ctx.signal,
      );
      added.push(stored);
      activity.push(eventEntry(stored.proposed ? "proposed" : "added", stored, source));
      counts.linkedAdded++;
      logApplied(ref, "linked-event", "added");
    } else {
      // A short event: the time goes at the top of its details instead.
      const note = routineNote(routine);
      const details = withNoteOnTop(parse(main.details).details, note);
      const changed = await updateAndFollow(main, { ...NO_CHANGES, details }, note);
      if (changed) counts.updated++;
      logApplied(ref, "note", changed ? "updated" : "no-change");
    }
  }

  for (const update of ctx.extraction.updates) {
    const found = await resolve(update.ref);
    if (!found.ok) {
      await refuse(update.ref, found.why, found.title, update.reason);
      continue;
    }
    let changed = false;
    if (found.event) {
      changed = await updateAndFollow(found.event, update.changes, update.reason);
    } else if (found.task) {
      const done = await updateTask(ctx, found.task, update.changes, update.reason);
      changed = done !== null;
      if (done) activity.push({ ...taskEntry("changed", done.task, source), change: done.change, reason: oneLine(update.reason) });
    }
    if (changed) counts.updated++;
    logApplied(update.ref, "update", changed ? "updated" : "no-change");
  }

  for (const cancellation of ctx.extraction.cancellations) {
    const found = await resolve(cancellation.ref);
    if (!found.ok && found.why === "gone") {
      // Already completed or removed (for example, a prep task of an event cancelled just now).
      logApplied(cancellation.ref, "cancel", "no-change");
      continue;
    }
    if (!found.ok) {
      await refuse(cancellation.ref, found.why, found.title, cancellation.reason);
      continue;
    }
    const item = found.event ?? found.task!;
    if (item.title.startsWith(CANCELLED_PREFIX)) {
      logApplied(cancellation.ref, "cancel", "no-change");
      continue;
    }
    const reason = oneLine(cancellation.reason);
    const line = `Cancelled by ${ctx.source} ${ctx.today}: ${reason}`;

    if (found.event) {
      const e = found.event;
      const details = paragraphs(parse(e.details).details, line);
      const after = await ctx.calendar.update(e.id, { ...eventFields(e), title: `${CANCELLED_PREFIX}${e.title}`, details }, { proposed: true });
      activity.push({ ...eventEntry("cancelled", after, source), reason });
      for (const t of await prepTasksFor(e.id)) {
        // A comment first, so the reason is there when someone looks at the completed task.
        await ctx.tasks.addComment(t.id, `Completed by Family Board because "${e.title}" was cancelled by ${ctx.source} on ${ctx.today}: ${reason}`);
        await ctx.tasks.complete(t.id);
        activity.push({ ...taskEntry("cancelled", t, source), reason });
        counts.tasksCompleted++;
      }
      for (const l of await linkedEventsFor(e)) {
        const lineFor = `Cancelled by ${ctx.source} ${ctx.today}: "${e.title}" was cancelled. ${reason}`;
        const afterLinked = await ctx.calendar.update(
          l.id,
          { ...eventFields(l), title: `${CANCELLED_PREFIX}${l.title}`, details: paragraphs(parse(l.details).details, lineFor) },
          { proposed: true },
        );
        activity.push({ ...eventEntry("cancelled", afterLinked, source), reason });
        counts.linkedCancelled++;
      }
    } else {
      // A task on its own is renamed and re-proposed rather than completed, so a person sees it.
      const t = found.task!;
      const after = await ctx.tasks.update(t.id, { title: `${CANCELLED_PREFIX}${t.title}`, notes: withHistory(t.notes, line) }, { proposed: true });
      activity.push({ ...taskEntry("cancelled", after, source), reason });
    }
    counts.cancelled++;
    logApplied(cancellation.ref, "cancel", "cancelled");
  }

  return { ...counts, activity, added };
}

/** An event's prep tasks: Family Board's own, linked to it. Only these move with it. */
export function prepTasksOf(open: StoredTask[], eventId: string): StoredTask[] {
  return open.filter((t) => t.forEventId === eventId && t.createdByService);
}

/** An event's linked events (a later pick-up), on any day: Family Board's own, not cancelled. */
export async function linkedEventsOf(calendar: CalendarStore, main: StoredEvent): Promise<StoredEvent[]> {
  return (await calendar.listLinked(main.id)).filter((e) => e.createdByService && !e.title.startsWith(CANCELLED_PREFIX));
}

export interface BoardChangeInput {
  kind: "task" | "event";
  id: string;
  changes: ItemChanges;
  /** Who made it (the screen's name), for the history line and the activity record. */
  by: string;
  /** Today in the family's timezone, YYYY-MM-DD. */
  today: string;
  tasks: TaskStore;
  calendar: CalendarStore;
  log: Logger;
}

/**
 * A person's own change to one item on the wall board, through the engine
 * with source "board": any item, only the item named, its prep tasks and
 * linked events moving with it as for email. Nothing is created, deleted,
 * completed or moved to another project or calendar.
 */
export async function applyBoardChange(input: BoardChangeInput): Promise<{
  outcome: "done" | "no-change" | "gone";
  activity: ActivityEntry[];
  counts: ChangeCounts;
}> {
  const ref = "B1";
  const result = await applyChanges({
    source: "board",
    by: input.by,
    extraction: { updates: [{ ref, changes: input.changes, reason: "" }], cancellations: [] },
    refs: new Map([[ref, { kind: input.kind, id: input.id, title: "" }]]),
    trusted: true,
    unknownItem: "",
    activitySource: { type: "board", label: input.by },
    today: input.today,
    tasks: input.tasks,
    calendar: input.calendar,
    // A board change never adds a "Check:" task: if the item has gone, the board says so.
    addCheck: async () => {},
    dedupKeys: new Set(),
    proposed: () => false,
    eventDetails: () => "",
    log: input.log,
  });
  const { activity, added: _added, ...counts } = result;
  const outcome = counts.checks > 0 ? "gone" : counts.updated > 0 ? "done" : "no-change";
  // No reason line: the typed text stays out of the log.
  return { outcome, activity: activity.map(({ reason: _r, ...entry }) => entry), counts };
}

/** What an event would become: its new fields, what each was, and how many days it moves. Null if nothing changes. */
export interface PlannedEventChange {
  next: ProposedEvent;
  /** Family Board's details paragraph (or a person's leading text) before and after. */
  core: string;
  details: string;
  /** "start 14:00", for the history line. */
  was: string[];
  change: ActivityChange;
  days: number;
}

/**
 * Works out an update to an event without writing anything. The engine
 * writes exactly this, and the board's change preview shows it.
 */
export function planEventChange(e: StoredEvent, c: ItemChanges): PlannedEventChange | null {
  const next = eventFields(e);
  const was: string[] = [];
  if (c.title !== null && c.title !== e.title) {
    was.push(`title "${e.title}"`);
    next.title = c.title;
  }
  if (c.date !== null && c.date !== e.date) {
    was.push(`date ${e.date}`);
    next.date = c.date;
  }
  // "" clears a time (only the board's Undo sends that, putting back an all-day event).
  const start = c.startTime === "" ? null : c.startTime;
  if (c.startTime !== null && start !== e.startTime) {
    was.push(`start ${e.startTime ?? "all day"}`);
    next.startTime = start;
    if (start === null) next.endTime = null;
  }
  // An end time only means something with a start: an all-day event given only a return time stays all-day.
  const end = c.endTime === "" ? null : c.endTime;
  if (c.endTime !== null && end !== next.endTime && next.startTime !== null) {
    was.push(`end ${e.endTime ?? "none"}`);
    next.endTime = end;
  }
  if (c.location !== null && c.location !== e.location) {
    was.push(`location "${e.location ?? "none"}"`);
    // "" clears it (an Undo putting back "no place").
    next.location = c.location || null;
  }
  // Only Family Board's own details paragraph is compared and replaced.
  const core = parse(e.details).details;
  let details = core;
  if (c.details !== null && c.details.trim() !== core) details = c.details.trim();
  // More detail is added alongside what's there, never in place of it.
  const more = c.moreDetails?.trim();
  if (more && !details.includes(more)) details = details ? `${details}\n${more}` : more;
  if (details !== core) was.push(`details "${truncate(oneLine(core) || "none", 80)}"`);
  if (was.length === 0) return null;
  // Over several days (or ending at midnight) the end is on a later day, so it may be earlier in the day than the start.
  const sameDay = !(e.lastDate && e.lastDate > e.date) && next.endTime !== "00:00";
  if (sameDay && next.startTime && next.endTime && next.endTime <= next.startTime) next.endTime = endTimeFor(next.startTime, null);

  const change: ActivityChange = {};
  const pairs: [ChangeField, string | null, string | null][] = [
    ["title", e.title, next.title],
    ["date", e.date, next.date],
    ["startTime", e.startTime, next.startTime],
    ["endTime", e.endTime, next.endTime],
    ["location", e.location, next.location],
    ["details", core, details],
  ];
  for (const [field, from, to] of pairs) if (from !== to) change[field] = fromTo(field, from, to);
  return { next, core, details, was, change, days: daysBetween(e.date, next.date) };
}

/**
 * Applies the listed fields to an event, with a history line saying what it
 * was before. Returns the event as it is now, what changed, and the number of
 * days it moved (0 if the date didn't change), or null if nothing actually
 * changed.
 */
async function updateEvent(
  ctx: ApplyChangesContext,
  e: StoredEvent,
  c: ItemChanges,
  reason: string,
): Promise<{ event: StoredEvent; change: ActivityChange; days: number } | null> {
  const plan = planEventChange(e, c);
  if (!plan) return null;
  const { next, days, change } = plan;
  const history = `${changedBy(ctx)}: was ${plan.was.join(", ")}.${oneLine(reason) ? ` ${oneLine(reason)}` : ""}`;
  next.details = paragraphs(plan.details, history);
  if (ctx.source === "board") {
    // A person's own edit: any event, nothing but these fields, Proposed as it was.
    const { about: _about, ...fields } = next;
    return { event: await ctx.calendar.editOnBoard(e.id, fields), change, days };
  }
  const event = await ctx.calendar.update(e.id, next, {
    // Trusted: keep it confirmed unless the date moved (decision 2 in #65).
    ...(days !== 0 || !ctx.trusted ? { proposed: true } : {}),
    dropUntrustedLine: ctx.trusted,
  });
  return { event, change, days };
}

/** Lines in a task's notes that say where it came from or what happened to it. A board change keeps them. */
const KEPT_TASK_LINE = /^(From email|From a shared|From voice|Said by|Said to|Sent by|Added on the board by|Changed |Cancelled |Why check: |Sender isn't|Not read:|Family Board )/;

/** A task's notes split into its own text and the lines a change keeps. */
export function taskNotesParts(notes: string): { own: string; kept: string[] } {
  const lines = notes.split("\n");
  return {
    own: lines.filter((l) => !KEPT_TASK_LINE.test(l.trim())).join("\n").trim(),
    kept: lines.filter((l) => KEPT_TASK_LINE.test(l.trim())),
  };
}

export interface PlannedTaskChange {
  changes: { title?: string; dueDate?: string | null; notes?: string };
  was: string[];
  change: ActivityChange;
}

/**
 * Works out an update to a task without writing anything. Tasks take a new
 * title and due date (or `date`, if that's what Claude used). On the board,
 * a person may also change the task's own text (`details` replaces it,
 * `moreDetails` adds a line); where it came from and its history are kept.
 */
export function planTaskChange(t: StoredTask, c: ItemChanges, source: ChangeSource): PlannedTaskChange | null {
  const changes: PlannedTaskChange["changes"] = {};
  const was: string[] = [];
  const change: ActivityChange = {};
  if (c.title !== null && c.title !== t.title) {
    was.push(`title "${t.title}"`);
    changes.title = c.title;
    change.title = fromTo("title", t.title, c.title);
  }
  const asked = c.dueDate ?? c.date;
  // "" clears the due date (only the board's Undo sends that).
  const due = asked === "" ? null : asked;
  if (asked !== null && due !== t.dueDate) {
    was.push(`due ${t.dueDate ?? "no date"}`);
    changes.dueDate = due;
    change.dueDate = fromTo("dueDate", t.dueDate, due);
  }
  if (source === "board") {
    const { own, kept } = taskNotesParts(t.notes);
    let next = own;
    if (c.details !== null && c.details.trim() !== own) next = c.details.trim();
    const more = c.moreDetails?.trim();
    if (more && !next.includes(more)) next = next ? `${next}\n${more}` : more;
    if (next !== own) {
      was.push(`details "${truncate(oneLine(own) || "none", 80)}"`);
      changes.notes = [next, ...kept].filter(Boolean).join("\n");
      change.details = fromTo("details", own, next);
    }
  }
  return was.length === 0 ? null : { changes, was, change };
}

async function updateTask(
  ctx: ApplyChangesContext,
  t: StoredTask,
  c: ItemChanges,
  reason: string,
): Promise<{ task: StoredTask; change: ActivityChange } | null> {
  const plan = planTaskChange(t, c, ctx.source);
  if (!plan) return null;
  const history = `${changedBy(ctx)}: was ${plan.was.join(", ")}.${oneLine(reason) ? ` ${oneLine(reason)}` : ""}`;
  if (ctx.source === "board") {
    // A person's own edit: any task, nothing but these fields, Proposed as it was.
    const task = await ctx.tasks.editOnBoard(t.id, { ...plan.changes, notes: withHistory(plan.changes.notes ?? t.notes, history) });
    return { task, change: plan.change };
  }
  const notes = ctx.trusted ? withoutUntrustedLineText(t.notes) : t.notes;
  // Trusted: keep it confirmed unless the due date moved (decision 2 in #65).
  const proposed = plan.changes.dueDate !== undefined || !ctx.trusted ? true : t.proposed;
  const { notes: _n, ...fields } = plan.changes;
  const task = await ctx.tasks.update(t.id, { ...fields, notes: withHistory(notes, history) }, { proposed });
  return { task, change: plan.change };
}

function eventFields(e: StoredEvent): ProposedEvent {
  return {
    title: e.title,
    date: e.date,
    startTime: e.startTime,
    endTime: e.endTime,
    location: e.location,
    about: e.about,
    details: e.details,
  };
}

function withHistory(text: string, line: string): string {
  return [text.trim(), line].filter(Boolean).join("\n");
}

/**
 * The details text for `CalendarStore.update`: the new details, then a
 * history line. The store keeps every other paragraph already on the event
 * (where it came from, earlier history, board notes, anything a person
 * typed) and adds the history line after any earlier ones.
 */
function paragraphs(details: string, history: string): string {
  return [details, history].filter(Boolean).join("\n\n");
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}
