import { createHash } from "node:crypto";
import { z } from "zod";
import { eventEntry, taskEntry, type ActivityRecorder } from "../activity/log.js";
import { IsoDateSchema, TimeOfDaySchema, type ProposedEvent, type ProposedTask } from "../domain/types.js";
import { NOTE_PREFIX } from "../integrations/eventDescription.js";
import {
  isMoveProject,
  MOVE_PROJECTS,
  type CalendarStore,
  type MoveProject,
  type StoredEvent,
  type TaskForConversion,
  type TaskStore,
} from "../integrations/types.js";
import { errorKind, type Logger } from "../log.js";
import { UNDO_WINDOW_MS, type ActionOutcome } from "./shared.js";
import { confirmKey, type BoardStateService } from "./state.js";

/**
 * Turning a task into a calendar event, or an event into a task, from the
 * wall board (#162; CLAUDE.md). A
 * signed-in person's own action, one item at a time, on any item, a
 * person's too. The automated jobs never convert.
 *
 * 1. Form: the item's page asks what the new item needs (a task's day and
 *    optional times; an event's project: Admin, Home or Kids).
 * 2. Preview: shows the new item as it will be and what happens to the
 *    original. Nothing is written. It carries a stamp of exactly what was
 *    shown (the new item and the original as it was).
 * 3. Convert: the item is read again and the new one worked out again; if
 *    the stamp differs, it changed since the preview and Convert refuses.
 *    The new item is saved first; only then is the original taken away (a
 *    task is ticked off with a comment saying where it went, so its
 *    comments and history stay in Todoist; an event is deleted to Google's
 *    bin). If that fails, the new item is taken off again, so nothing is
 *    lost and nothing is doubled.
 * 4. Undo, within 10 minutes: the original comes back (the task re-opened,
 *    the event restored from the bin) and then the new item is taken off,
 *    unless someone has changed the new item since.
 *
 * Carried over: the title, the day, who it's about, the notes and details,
 * a task's Todoist comments (board notes and claims are comments) and who's
 * doing it, an event's time and place (as lines in the task's notes), and
 * whether it's still Proposed. The new item belongs to whoever the original
 * belonged to: a person's stays a person's, so the automated jobs still
 * can't touch it.
 *
 * Refused: Shopping and tasks outside Admin, Home and Kids, anything that
 * repeats, subtasks and tasks with subtasks, prep tasks, events with prep
 * tasks or linked events (or linked to another), and all-day events over
 * several days.
 *
 * Logs say which action and how it went, never titles or text.
 */

/** Why an item can't be converted, as MESSAGES keys. */
export type ConvertRefusal = "convert-repeats" | "convert-part" | "convert-linked" | "convert-days";
/** What the form needs again, as MESSAGES keys. */
export type ConvertProblem = "convert-when" | "convert-project";

export const CONVERTED_TO_EVENT = "Made into an event on the board";
export const CONVERTED_TO_TASK = "Made into a task on the board";

/** What the form sends: the new event's day and times, or the new task's project. Strings from the form, checked here. */
export interface ConvertInput {
  date?: string;
  startTime?: string;
  endTime?: string;
  project?: string;
}

/** What the form starts with. */
export interface ConvertStart {
  kind: "task" | "event";
  id: string;
  title: string;
  /** Task to event: the due day and time, if it has them. */
  date: string | null;
  startTime: string | null;
  /** Event to task: the projects to pick from. */
  projects: readonly MoveProject[];
}

export interface ConvertPreview {
  /** Each line of the new item, as the page shows it. */
  lines: { label: string; value: string }[];
  /** What happens to the original. */
  original: string;
  stamp: string;
  /** The form's values, checked, to send again with Convert. */
  input: ConvertInput;
}

type Result<T> = { outcome: ActionOutcome; message?: ConvertRefusal | ConvertProblem } & Partial<T>;

type Source = { kind: "task"; info: TaskForConversion } | { kind: "event"; event: StoredEvent };

type Plan =
  | { to: "event"; event: ProposedEvent; proposed: boolean; byPerson: boolean; input: ConvertInput }
  | { to: "task"; task: ProposedTask; proposed: boolean; byPerson: boolean; input: ConvertInput };

const blank = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const ToEventSchema = z
  .object({
    date: IsoDateSchema.refine((d) => !Number.isNaN(Date.parse(`${d}T12:00:00Z`)) && new Date(`${d}T12:00:00Z`).toISOString().startsWith(d)),
    startTime: z.preprocess(blank, TimeOfDaySchema.optional()),
    endTime: z.preprocess(blank, TimeOfDaySchema.optional()),
  })
  // An end time needs a start time before it.
  .refine((v) => !v.endTime || (v.startTime !== undefined && v.endTime > v.startTime));

/** "Tue 2 Dec" */
export function dayLabel(date: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" }).format(new Date(`${date}T12:00:00Z`));
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

export class BoardConvert {
  constructor(
    private readonly deps: {
      tasks: TaskStore;
      calendar: CalendarStore;
      state: BoardStateService;
      log: Logger;
      onChange: () => void;
      now: () => Date;
      timeZone: string;
      activity?: ActivityRecorder;
    },
  ) {}

  /** What the form starts with, or why this item can't be converted. Read-only. */
  async start(kind: "task" | "event", id: string): Promise<Result<{ start: ConvertStart }>> {
    return this.guard("convert-form", kind, async () => {
      const source = await this.load(kind, id);
      if ("outcome" in source) return source;
      if (source.kind === "task") {
        const t = source.info.task;
        return { outcome: "done", start: { kind, id, title: t.title, date: t.dueDate, startTime: source.info.dueTime, projects: MOVE_PROJECTS } };
      }
      return { outcome: "done", start: { kind, id, title: source.event.title, date: null, startTime: null, projects: MOVE_PROJECTS } };
    });
  }

  /** The new item as it would be. Nothing is written. */
  async preview(kind: "task" | "event", id: string, input: ConvertInput): Promise<Result<{ preview: ConvertPreview; title: string }>> {
    return this.guard("convert-preview", kind, async () => {
      const source = await this.load(kind, id);
      if ("outcome" in source) return source;
      const plan = this.plan(source, input);
      if ("outcome" in plan) return plan;
      return { outcome: "done", title: titleOf(source), preview: { ...describe(plan), stamp: stampOf(source, plan), input: plan.input } };
    });
  }

  /** Makes the new item, then takes the original away. Refuses if anything changed since the preview. */
  async apply(kind: "task" | "event", id: string, input: ConvertInput, stamp: string, screen: string): Promise<Result<{ to: { kind: "task" | "event"; id: string } }>> {
    return this.guard("convert", kind, async () => {
      const { tasks, calendar, state, log } = this.deps;
      const source = await this.load(kind, id);
      if ("outcome" in source) return source;
      const plan = this.plan(source, input);
      if ("outcome" in plan) return plan;
      if (stampOf(source, plan) !== stamp) return { outcome: "stale" };

      const day = this.today();
      const was = source.kind === "task" ? `Was a task in ${source.info.task.project}` : "Was a calendar event";
      const made =
        plan.to === "event"
          ? await calendar.add(
              { ...plan.event, details: join(plan.event.details, `${was}, made into an event on the board (${screen}, ${day}).`) },
              { proposed: plan.proposed, byPerson: plan.byPerson },
            )
          : await tasks.add(
              { ...plan.task, notes: join(plan.task.notes, `${was}, made into a task on the board (${screen}, ${day}).`) },
              { proposed: plan.proposed, byPerson: plan.byPerson },
            );
      const to = { kind: plan.to, id: made.id } as const;

      // Only now that the new one is saved does the original go.
      try {
        if (source.kind === "task") {
          await tasks.addComment(id, `Made into a calendar event on the board (${screen}, ${day}).`);
          await tasks.complete(id);
        } else {
          await calendar.remove(id, { personsOwnConversion: true });
        }
      } catch (err) {
        log.error("board.convert_original_failed", { kind, error: errorKind(err) });
        // Take the new one off again, so the item isn't there twice. If that fails too, two is better than none.
        try {
          if (to.kind === "event") await calendar.remove(to.id, { personsOwnConversion: true });
          else await tasks.deleteTask(to.id);
        } catch (undoErr) {
          log.error("board.convert_rollback_failed", { kind: to.kind, error: errorKind(undoErr) });
        }
        return { outcome: "failed" };
      }

      // It's converted either way: without this, there's just no Undo.
      try {
        await state.update((s) => {
          s.recentConversions[confirmKey(to.kind, to.id)] = { from: { kind, id }, stamp: made.updatedAt ?? null, at: this.deps.now().toISOString() };
        });
      } catch (err) {
        log.error("board.convert_undo_not_kept", { kind: to.kind, error: errorKind(err) });
      }
      const by = { type: "board" as const, label: screen };
      await this.deps.activity?.record([
        "dueDate" in made
          ? { ...taskEntry("converted", made, by), reason: CONVERTED_TO_TASK }
          : { ...eventEntry("converted", made, by), reason: CONVERTED_TO_EVENT },
      ]);
      return { outcome: "done", to };
    });
  }

  /**
   * Undo, within 10 minutes. `kind` and `id` are the new item's. The
   * original comes back first, then the new item goes, so a failure part
   * way leaves it twice rather than not at all.
   */
  async undo(kind: "task" | "event", id: string): Promise<Result<object>> {
    return this.guard("unconvert", kind, async () => {
      const { tasks, calendar, state } = this.deps;
      const kept = (await state.read()).recentConversions[confirmKey(kind, id)];
      if (!kept || Date.parse(kept.at) + UNDO_WINDOW_MS <= this.deps.now().getTime()) return { outcome: "too-late" };
      const now = kind === "task" ? await tasks.get(id) : await calendar.get(id);
      // Someone has changed, ticked off or deleted the new one since: that's theirs to keep.
      if (!now || (now.updatedAt ?? null) !== kept.stamp) return { outcome: "stale" };

      if (kept.from.kind === "task") {
        await tasks.reopen(kept.from.id);
      } else if (!(await calendar.restore(kept.from.id, { personsOwnConversion: true }))) {
        return { outcome: "too-late" };
      }
      if (kind === "task") await tasks.deleteTask(id);
      else await calendar.remove(id, { personsOwnConversion: true });
      await state.update((s) => {
        delete s.recentConversions[confirmKey(kind, id)];
      });
      return { outcome: "done" };
    });
  }

  private async guard<T extends { outcome: ActionOutcome }>(action: string, kind: "task" | "event", run: () => Promise<T>): Promise<T | { outcome: "failed" }> {
    let result: T | { outcome: "failed" };
    try {
      result = await run();
    } catch (err) {
      this.deps.log.error("board.action_failed", { action, kind, error: errorKind(err) });
      result = { outcome: "failed" };
    }
    if (result.outcome === "done" && action !== "convert-form" && action !== "convert-preview") this.deps.onChange();
    this.deps.log.info("board.action", { action, kind, outcome: result.outcome });
    return result;
  }

  private today(): string {
    return new Intl.DateTimeFormat("en-GB", { timeZone: this.deps.timeZone, day: "numeric", month: "short" }).format(this.deps.now());
  }

  /** The item as it is now, or why it can't be converted. */
  private async load(kind: "task" | "event", id: string): Promise<Source | { outcome: ActionOutcome; message?: ConvertRefusal }> {
    const { tasks, calendar } = this.deps;
    if (kind === "task") {
      const info = await tasks.getForConversion(id);
      if (!info) return { outcome: "not-found" };
      // Only Admin, Home and Kids: never Shopping, never the rest of the account.
      if (!isMoveProject(info.task.project)) return { outcome: "not-allowed" };
      if (info.recurring) return { outcome: "not-allowed", message: "convert-repeats" };
      if (info.subtask || info.hasSubtasks) return { outcome: "not-allowed", message: "convert-part" };
      if (info.task.forEventId) return { outcome: "not-allowed", message: "convert-linked" };
      return { kind, info };
    }
    const event = await calendar.get(id);
    if (!event) return { outcome: "not-found" };
    if (event.recurring) return { outcome: "not-allowed", message: "convert-repeats" };
    if (event.lastDate && event.lastDate > event.date) return { outcome: "not-allowed", message: "convert-days" };
    if (event.forEventId) return { outcome: "not-allowed", message: "convert-linked" };
    const [linked, open] = await Promise.all([calendar.listLinked(id), tasks.listOpen()]);
    if (linked.length > 0 || open.some((t) => t.forEventId === id)) return { outcome: "not-allowed", message: "convert-linked" };
    return { kind, event };
  }

  /** The new item, from the item as it is now and the form's values. */
  private plan(source: Source, input: ConvertInput): Plan | { outcome: ActionOutcome; message: ConvertProblem } {
    if (source.kind === "task") {
      const when = ToEventSchema.safeParse(input);
      if (!when.success) return { outcome: "not-understood", message: "convert-when" };
      const { task, comments } = source.info;
      const { date, startTime, endTime } = when.data;
      const details = [
        task.notes.trim(),
        task.assignee ? `For: ${task.assignee}` : "",
        ...comments.map((c) => (c.startsWith(NOTE_PREFIX) ? c : `Comment: ${c}`)),
      ];
      return {
        to: "event",
        event: { title: task.title, date, startTime: startTime ?? null, endTime: endTime ?? null, location: null, about: task.about, details: join(...details) },
        proposed: task.proposed,
        byPerson: !task.createdByService,
        input: { date, ...(startTime ? { startTime } : {}), ...(endTime ? { endTime } : {}) },
      };
    }
    const project = input.project ?? "";
    if (!isMoveProject(project)) return { outcome: "not-understood", message: "convert-project" };
    const e = source.event;
    const notes = join(
      e.details.trim(),
      e.startTime ? `When: ${e.startTime}${e.endTime ? `–${e.endTime}` : ""}` : "",
      e.location ? `Where: ${e.location}` : "",
    );
    return {
      to: "task",
      task: { title: e.title, dueDate: e.date, project, about: e.about, assignee: null, notes },
      proposed: e.proposed,
      byPerson: !e.createdByService,
      input: { project },
    };
  }
}

function join(...parts: string[]): string {
  return parts.map((p) => p.trim()).filter(Boolean).join("\n\n");
}

function titleOf(source: Source): string {
  return source.kind === "task" ? source.info.task.title : source.event.title;
}

/** Exactly what the preview showed: the new item, and the original as it was. */
function stampOf(source: Source, plan: Plan): string {
  const original = source.kind === "task" ? [source.info.task.updatedAt ?? null, source.info.comments.length] : [source.event.updatedAt ?? null];
  const item = plan.to === "event" ? plan.event : plan.task;
  return createHash("sha256").update(JSON.stringify([source.kind, original, item, plan.proposed, plan.byPerson])).digest("hex").slice(0, 32);
}

function describe(plan: Plan): Pick<ConvertPreview, "lines" | "original"> {
  const lines: { label: string; value: string }[] = [];
  if (plan.to === "event") {
    const e = plan.event;
    lines.push({ label: "Becomes", value: "A calendar event" });
    lines.push({ label: "Title", value: e.title });
    lines.push({ label: "Day", value: dayLabel(e.date) });
    lines.push({ label: "Time", value: e.startTime ? `${e.startTime}${e.endTime ? `–${e.endTime}` : ""}` : "All day" });
    if (e.about) lines.push({ label: "About", value: e.about });
    if (e.details) lines.push({ label: "Details", value: clip(e.details, 400) });
  } else {
    const t = plan.task;
    lines.push({ label: "Becomes", value: `A task in ${t.project}` });
    lines.push({ label: "Title", value: t.title });
    lines.push({ label: "Due", value: t.dueDate ? dayLabel(t.dueDate) : "No date" });
    if (t.about) lines.push({ label: "About", value: t.about });
    if (t.notes) lines.push({ label: "Notes", value: clip(t.notes, 400) });
  }
  if (plan.proposed) lines.push({ label: "Still to check", value: "Yes, as it is now" });
  const original =
    plan.to === "event"
      ? "The task is ticked off in Todoist, with a comment saying it became an event, so its comments stay there."
      : "The event is deleted from the calendar (Google keeps it in its bin for 30 days).";
  return { lines, original };
}
