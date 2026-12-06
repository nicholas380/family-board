import type { ExtractedEvent, ExtractedTask } from "../domain/types.js";
import { endTimeFor } from "../integrations/googleCalendar.js";

/**
 * Routine changes at a set time: a later pick-up, an earlier drop-off, an
 * early finish (decision 4 in #65).
 *
 * Claude marks one as an event with `forEvent` (a new event in the same
 * letter) or `forRef` (an event already on the board). Code, not Claude,
 * decides what it becomes:
 * - The main event is all-day or longer than 4 hours (a school trip): a
 *   separate, linked 15-minute event at that time ("Pick up from school
 *   trip, back about 4pm" at 16:00). It moves and is cancelled with its
 *   main event, like a prep task.
 * - The main event is 4 hours or shorter (a play): a note at the top of the
 *   main event's details ("Children arrive 5.45pm") instead.
 */

/** A main event longer than this (or all-day) gets a linked event; otherwise a note. */
export const LINKED_EVENT_AFTER_MINUTES = 4 * 60;
/** How long a linked event is when Claude gives no end time. */
export const LINKED_EVENT_MINUTES = 15;

type Timing = { startTime: string | null; endTime: string | null };

/** The event's length in minutes, or null if it's all-day. An event with no end lasts an hour, as in the calendar. */
export function eventMinutes(e: Timing): number | null {
  if (!e.startTime) return null;
  return minutes(endTimeFor(e.startTime, e.endTime)) - minutes(e.startTime);
}

/** Whether a routine change for this main event is a linked event (true) or a note on it (false). */
export function wantsLinkedEvent(main: Timing): boolean {
  const length = eventMinutes(main);
  return length === null || length > LINKED_EVENT_AFTER_MINUTES;
}

/** The note for the main event's details: the routine change's title, then its details' first line if any. */
export function routineNote(routine: Pick<ExtractedEvent, "title" | "details">): string {
  const extra = routine.details.trim().split(/\r?\n/)[0]?.trim() ?? "";
  const title = routine.title.trim();
  if (!extra || title.includes(extra)) return title;
  return `${title.replace(/[.!]$/, "")}. ${extra}`;
}

/** Details with the note at the top. Unchanged if the note is already there. */
export function withNoteOnTop(details: string, note: string): string {
  const core = details.trim();
  if (core.includes(note)) return core;
  return core ? `${note}\n${core}` : note;
}

/** The linked event as it's written: its own time, 15 minutes long unless Claude gave an end. */
export function asLinkedEvent<T extends ExtractedEvent>(routine: T): T {
  const start = routine.startTime!;
  const end = routine.endTime && routine.endTime > start ? routine.endTime : plusMinutes(start, LINKED_EVENT_MINUTES);
  return { ...routine, endTime: end };
}

export interface RoutinePlan {
  /** New events to write. A linked event's `forEvent` is its main event's position in this list. */
  events: ExtractedEvent[];
  /** New tasks, with `forEvent` pointing into the new `events`. */
  tasks: ExtractedTask[];
  /** Routine changes for events already on the board, for the change engine. */
  forRefs: (ExtractedEvent & { forRef: string })[];
  /** How many were turned into a note on a new event. */
  notes: number;
}

/**
 * Sorts the routine changes in one extraction before anything is written:
 * those for an existing ref go to the change engine; those for a new event
 * become a linked event or are folded into that event's details as a note.
 * A routine change whose `forEvent` doesn't point at an ordinary event in
 * the list is kept as an ordinary event.
 */
export function planRoutineChanges(extraction: { events: ExtractedEvent[]; tasks: ExtractedTask[] }): RoutinePlan {
  const events = extraction.events.map((e) => ({ ...e }));
  const forRefs: RoutinePlan["forRefs"] = [];
  const keep = events.map(() => true);
  const isRoutine = (e: ExtractedEvent) => (e.forEvent ?? null) !== null || Boolean(e.forRef);
  let notes = 0;

  events.forEach((e, i) => {
    if (e.forRef) {
      forRefs.push({ ...e, forEvent: null, forRef: e.forRef });
      keep[i] = false;
      return;
    }
    const p = e.forEvent ?? null;
    if (p === null) return;
    const main = events[p];
    if (p === i || !main || isRoutine(extraction.events[p]!)) {
      e.forEvent = null;
      return;
    }
    if (e.startTime && wantsLinkedEvent(main)) {
      Object.assign(e, asLinkedEvent(e));
      return;
    }
    main.details = withNoteOnTop(main.details, routineNote(e));
    keep[i] = false;
    notes++;
  });

  // Positions after the dropped ones are taken out.
  const newIndex: (number | null)[] = [];
  let n = 0;
  for (const k of keep) newIndex.push(k ? n++ : null);
  const remap = (i: number | null | undefined) => (i === null || i === undefined ? null : (newIndex[i] ?? null));

  return {
    events: events.filter((_, i) => keep[i]).map((e) => ({ ...e, forEvent: remap(e.forEvent), forRef: null })),
    tasks: extraction.tasks.map((t) => ({ ...t, forEvent: remap(t.forEvent) })),
    forRefs,
    notes,
  };
}

function minutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

function plusMinutes(hhmm: string, add: number): string {
  const total = Math.min(minutes(hhmm) + add, 23 * 60 + 59);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}
