import { createHash, randomBytes } from "node:crypto";
import type { ActivityChange, ActivityReader, ActivityRecord, ActivityRecorder, ChangeField } from "../activity/log.js";
import type { RateLimiter } from "../auth/rateLimit.js";
import {
  applyBoardChange,
  linkedEventsOf,
  planEventChange,
  planTaskChange,
  prepTasksOf,
  taskNotesParts,
} from "../changes/engine.js";
import { currentValue, SUGGESTION_FIELDS } from "../changes/suggest.js";
import type { HeardChangeOutcome, HeardFields } from "../capture/service.js";
import type { BoardChangeAnswer, ItemChanges } from "../domain/types.js";
import { parse } from "../integrations/eventDescription.js";
import {
  ExtractionError,
  PROJECTS,
  type BoardChangeItem,
  type BoardChangeProposer,
  type CalendarStore,
  type StoredEvent,
  type StoredTask,
  type TaskStore,
} from "../integrations/types.js";
import { errorKind, type Logger } from "../log.js";
import { addDays, localNow } from "../time.js";
import { combine, dayDate, INBOX_DAYS } from "./inbox.js";
import { CHANGE_TEXT_MAX, MESSAGES, RECORD_ID, UNDO_WINDOW_MS, type ActionOutcome, type ChangeLine, type ChangePreview, type HeardChoice } from "./shared.js";
import type { BoardStateService, KeptChange } from "./state.js";

/**
 * A person's own change to one item on the wall board (#38; CLAUDE.md).
 *
 * 1. Preview: the item is fetched by its real ID, Claude (the voice model)
 *    turns the typed text into a change to that item, the code checks it,
 *    and the board shows before → after. Nothing is written to Todoist or
 *    the calendar. The change waits in board state for 10 minutes under a
 *    random token, with the item's stamp.
 * 2. Apply: the item is fetched again; if its stamp differs, it changed since
 *    the preview and Apply refuses. Otherwise the change goes through the
 *    change engine with source "board" (changes/engine.ts), which may change
 *    any item, keeps its Proposed state, and moves its prep tasks and linked
 *    events with it. A `changed` activity record shows it in the Inbox.
 * 3. Undo, within 10 minutes: the values from before go back through the
 *    engine, unless the item has changed again since.
 *
 * Only the title, date, start and end time, place and details change (a
 * task: title, due date and its own text). Nothing is created, deleted,
 * completed or moved to another project or calendar. Shopping has its own
 * controls and isn't changed this way.
 *
 * Logs say which action and how it went, never the typed text, titles or
 * values. One Claude call per Preview; none for Apply or Undo. Previews are
 * limited per screen (CHANGE_PREVIEWS_PER_HOUR).
 *
 * A suggested change (#81, #82) is applied the same way: the Inbox row is
 * the preview, and Apply change sends only the row's activity record IDs.
 * The change is worked out again here from the log (never from the
 * request), refused if the event has changed since it was suggested, and
 * written as above, with the same Undo. No Claude call.
 */

export const CHANGE_PREVIEWS_PER_HOUR = 30;
/** A heard change that could mean more items than this asks the person to say which. */
export const MAX_CHOICES = 5;

/** What the board says when a heard change goes no further (#80). */
export const HEARD_MESSAGES = {
  refused: "The board can't delete or cancel things. Say what's changed instead.",
  "one-at-a-time": "Please say one change at a time.",
  nothing: "That wouldn't change anything.",
  "not-found": "I couldn't find that on the board, so nothing has changed.",
  "from-home": "Changes are made from Home.",
} as const;
const TOO_MANY_CHOICES = "That could be several things. Say which one, with its day.";

export type HeardResult =
  | { outcome: "done"; choices: HeardChoice[] }
  | { outcome: "not-understood"; reason: string }
  | { outcome: "failed" };

/** A heard change as the Change button's answer for this item. Only the allowed fields; a task's date is its due date. */
function heardAnswer(kind: "task" | "event", f: HeardFields): BoardChangeAnswer {
  return {
    understood: true, reason: "", title: f.title, date: kind === "event" ? f.date : null, dueDate: kind === "task" ? f.date : null,
    startTime: f.startTime, endTime: f.endTime, location: f.location, details: f.details, moreDetails: undefined,
  };
}

function whenOf(item: Item): string {
  if (item.kind === "task") return item.task.dueDate ? dayDate(item.task.dueDate) : "";
  return [dayDate(item.event.date), item.event.startTime ?? ""].filter(Boolean).join(" ");
}
/** Dates a change may move an item to: from a year back to two years ahead. */
const DAYS_BACK = 366;
const DAYS_AHEAD = 2 * 366;

export const REFUSED_REASON = MESSAGES["not-understood"]!;
export const UNDONE_REASON = "Undone on the board";
const NOTHING_CHANGES = "That wouldn't change anything.";
const TASK_HAS_NO_TIME = "A task has no time or place. I can change its title, due date or details.";

export type PreviewResult =
  | { outcome: "done"; preview: ChangePreview }
  | { outcome: "not-understood"; reason: string }
  | { outcome: Exclude<ActionOutcome, "done" | "not-understood"> };

export type ChangeResult = { outcome: ActionOutcome; token?: string };

/** Applying a suggestion: as ChangeResult, plus a MESSAGES key when the usual message for the outcome won't do. */
export type SuggestionResult = ChangeResult & { message?: "suggestion-stale" | "suggestion-too-long" };

/**
 * The `suggested` records an Inbox row sent (Apply change or Ignore), as
 * the log has them: each must be a suggestion, all for one event, and not
 * already applied or ignored (those are left out). Anything else refuses.
 */
export function suggestionsOf(
  log: ActivityRecord[],
  ids: string[],
  done: Record<string, string>,
): { eventId: string; records: ActivityRecord[] } | "not-allowed" | "not-found" | "nothing-to-do" {
  // One row's records: a few at most. Anything that doesn't look like record IDs is refused.
  if (ids.length === 0 || ids.length > 100 || !ids.every((id) => RECORD_ID.test(id))) return "not-allowed";
  const byId = new Map(log.map((r) => [r.id, r]));
  const found: ActivityRecord[] = [];
  for (const id of new Set(ids)) {
    const record = byId.get(id);
    if (!record) return "not-found";
    if (record.action !== "suggested" || record.item.kind !== "event") return "not-allowed";
    found.push(record);
  }
  if (new Set(found.map((r) => r.item.id)).size !== 1) return "not-allowed";
  const records = found.filter((r) => !done[r.id]).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (records.length === 0) return "nothing-to-do";
  return { eventId: records[0]!.item.id, records };
}

/** Records the Inbox could show: the last INBOX_DAYS days. */
export const suggestionWindow = (now: Date) => new Date(now.getTime() - INBOX_DAYS * 86_400_000);

/** A details value the log may have cut (activity/log.ts fromTo ends a cut one with "…"). Refusing a real "…" is the safe side. */
const mayBeCut = (v: string | null | undefined) => typeof v === "string" && v.endsWith("…");

type Item = { kind: "task"; task: StoredTask } | { kind: "event"; event: StoredEvent };

const NO_CHANGES: ItemChanges = {
  title: null, date: null, startTime: null, endTime: null, location: null, details: null, dueDate: null,
};

/**
 * What an item looks like for "has it changed since?": the store's own
 * last-changed time when it gives one, and every field a change or a person
 * could alter, so a store without that time is still checked.
 */
export function stampOf(item: StoredTask | StoredEvent): string {
  const fields =
    "dueDate" in item
      ? [item.updatedAt ?? "", item.title, item.dueDate, item.notes, item.project, item.proposed, item.completed]
      : [item.updatedAt ?? "", item.title, item.date, item.startTime, item.endTime, item.location, item.details, item.proposed];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 32);
}

/** The item as Claude sees it: its own fields, and its own details text only. */
export function changeItemOf(item: Item): BoardChangeItem {
  if (item.kind === "event") {
    const e = item.event;
    return {
      kind: "event", title: e.title, date: e.date, startTime: e.startTime, endTime: e.endTime,
      location: e.location, details: parse(e.details).details, project: null,
      ...(e.lastDate && e.lastDate > e.date ? { lastDate: e.lastDate } : {}),
    };
  }
  const t = item.task;
  return {
    kind: "task", title: t.title, date: t.dueDate, startTime: null, endTime: null,
    location: null, details: taskNotesParts(t.notes).own, project: t.project,
  };
}

/**
 * Checks Claude's answer in code, whatever it says: only the allowed fields
 * for the kind of item, a date in a sensible range, an end after the start,
 * and an all-day event given a time only with a start. Returns the change,
 * or a one-line reason why nothing changes.
 */
export function checkAnswer(
  item: BoardChangeItem,
  answer: BoardChangeAnswer,
  today: string,
): { ok: true; changes: ItemChanges } | { ok: false; reason: string } {
  if (!answer.understood) return { ok: false, reason: answer.reason || REFUSED_REASON };
  const inRange = (d: string | null) => d === null || (d >= addDays(today, -DAYS_BACK) && d <= addDays(today, DAYS_AHEAD));
  const more = answer.moreDetails;

  if (item.kind === "task") {
    const due = answer.dueDate ?? answer.date;
    const changes: ItemChanges = { ...NO_CHANGES, title: answer.title, dueDate: due, details: answer.details, moreDetails: more };
    const anything = changes.title !== null || due !== null || changes.details !== null || Boolean(more);
    if (!anything && (answer.startTime || answer.endTime || answer.location)) return { ok: false, reason: TASK_HAS_NO_TIME };
    if (!inRange(due)) return { ok: false, reason: "That date is too far away." };
    return { ok: true, changes };
  }

  const date = answer.date ?? answer.dueDate;
  if (!inRange(date)) return { ok: false, reason: "That date is too far away." };
  if (item.startTime === null && answer.startTime === null && answer.endTime !== null) {
    return { ok: false, reason: "Say a start time to give an all-day event a time." };
  }
  const start = answer.startTime ?? item.startTime;
  const end = answer.endTime ?? (answer.startTime !== null ? shifted(item, answer.startTime) : item.endTime);
  // Over several days, or ending at midnight, the end is on a later day than the start.
  if (start && end && end <= start && end !== "00:00" && !item.lastDate) return { ok: false, reason: "The end would be before the start." };
  return {
    ok: true,
    changes: {
      ...NO_CHANGES,
      title: answer.title,
      date,
      startTime: answer.startTime,
      endTime: answer.endTime,
      location: answer.location,
      details: answer.details,
      moreDetails: more,
    },
  };
}

/** The end an event would keep if only its start moved: the old end, unless the move takes the start past it. */
function shifted(item: BoardChangeItem, newStart: string): string | null {
  // Over several days, the end is on the last day, so a new start never passes it.
  if (item.lastDate || item.endTime === "00:00") return item.endTime;
  return item.endTime && item.endTime > newStart ? item.endTime : null;
}

const LABELS: Record<ChangeField, string> = {
  title: "Title",
  date: "Date",
  dueDate: "Due",
  startTime: "Time",
  endTime: "Ends",
  location: "Place",
  details: "Details",
};
const ORDER: ChangeField[] = ["title", "date", "dueDate", "startTime", "endTime", "location", "details"];

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

/** "Time 14:00 → 14:30", "Place (none) → Leisure centre". */
export function previewLines(change: ActivityChange): ChangeLine[] {
  const show = (field: ChangeField, v: string | null) => {
    if (v === null || v === "") return field === "startTime" ? "all day" : "(none)";
    if (field === "date" || field === "dueDate") return dayDate(v);
    return field === "details" ? clip(v, 80) : v;
  };
  return ORDER.filter((f) => change[f]).map((f) => ({ label: LABELS[f], from: show(f, change[f]!.from), to: show(f, change[f]!.to) }));
}

/**
 * The values to put back for Undo: each changed field as it was on the item
 * itself (never the activity record's, which cuts long details), with ""
 * where it was empty, to clear it.
 */
function undoOf(item: Item, change: ActivityChange): ItemChanges {
  const own = changeItemOf(item);
  const was = (f: ChangeField, value: string | null) => (change[f] ? (value ?? "") : null);
  return {
    title: was("title", own.title),
    date: item.kind === "event" ? was("date", own.date) : null,
    startTime: was("startTime", own.startTime),
    endTime: was("endTime", own.endTime),
    location: was("location", own.location),
    details: was("details", own.details),
    dueDate: item.kind === "task" ? was("dueDate", own.date) : null,
  };
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export interface BoardChangesDeps {
  tasks: TaskStore;
  calendar: CalendarStore;
  state: BoardStateService;
  proposer: BoardChangeProposer;
  /** Previews per screen (session key); see CHANGE_PREVIEWS_PER_HOUR. */
  limiter: RateLimiter;
  log: Logger;
  timeZone: string;
  /** Called after anything changes, to clear the board's cache. */
  onChange: () => void;
  activity?: ActivityRecorder;
  /** The activity log, read back to apply a suggestion. Without it, suggestions can't be applied. */
  reader?: Pick<ActivityReader, "list">;
  now?: () => Date;
  newToken?: () => string;
}

export class BoardChanges {
  constructor(private readonly deps: BoardChangesDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private today(): string {
    return localNow(this.now(), this.deps.timeZone).date;
  }

  private token(): string {
    return this.deps.newToken?.() ?? randomBytes(16).toString("base64url");
  }

  /** The item, fresh, if a change may touch it: any event; any open task in the family's projects but Shopping. */
  private async load(kind: "task" | "event", id: string): Promise<Item | "not-found" | "not-allowed"> {
    if (kind === "event") {
      const event = await this.deps.calendar.get(id);
      return event ? { kind, event } : "not-found";
    }
    const task = await this.deps.tasks.get(id);
    if (!task) return "not-found";
    // Only the family's projects, and not Shopping (its own tab has its own controls).
    if (!(PROJECTS as readonly string[]).includes(task.project) || task.project === "Shopping") return "not-allowed";
    return { kind, task };
  }

  private log(action: string, kind: string, outcome: string, screen: string, extra: Record<string, number | boolean> = {}) {
    this.deps.log.info("board.action", { action, kind, outcome, screen, ...extra });
  }

  async preview(kind: "task" | "event", id: string, text: string, screen: string, sessionKey: string): Promise<PreviewResult> {
    const result = await this.previewInner(kind, id, text, screen, sessionKey).catch((err: unknown): PreviewResult => {
      this.deps.log.error("board.action_failed", { action: "change-preview", kind, screen, error: errorKind(err) });
      return { outcome: "failed" };
    });
    this.log("change-preview", kind, result.outcome, screen);
    return result;
  }

  private async previewInner(kind: "task" | "event", id: string, text: string, screen: string, sessionKey: string): Promise<PreviewResult> {
    const typed = text.trim();
    if (!typed || typed.length > CHANGE_TEXT_MAX) return { outcome: "not-allowed" };
    if (this.deps.limiter.hit(sessionKey) > 0) {
      this.deps.log.warn("board.change_rate_limited", { count: this.deps.limiter.count(sessionKey), limit: CHANGE_PREVIEWS_PER_HOUR });
      return { outcome: "too-many" };
    }
    const item = await this.load(kind, id);
    if (typeof item === "string") return { outcome: item };
    const seen = changeItemOf(item);

    let answer: BoardChangeAnswer;
    try {
      answer = await this.deps.proposer.propose({ item: seen, text: typed });
    } catch (err) {
      if (err instanceof ExtractionError) return { outcome: "failed" };
      throw err;
    }
    return this.pendingFor(item, answer, screen);
  }

  /**
   * Checks an answer against the item, works out the change, and keeps it
   * under a new token for Apply. Writes nothing to Todoist or the calendar.
   */
  private async pendingFor(item: Item, answer: BoardChangeAnswer, screen: string): Promise<PreviewResult> {
    const kind = item.kind;
    const id = item.kind === "event" ? item.event.id : item.task.id;
    const checked = checkAnswer(changeItemOf(item), answer, this.today());
    if (!checked.ok) return { outcome: "not-understood", reason: checked.reason };

    const plan =
      item.kind === "event" ? planEventChange(item.event, checked.changes) : planTaskChange(item.task, checked.changes, "board");
    if (!plan) return { outcome: "not-understood", reason: NOTHING_CHANGES };

    let also = "";
    if (item.kind === "event" && "days" in plan && plan.days !== 0) {
      const prep = prepTasksOf(await this.deps.tasks.listOpen(), item.event.id).filter((t) => t.dueDate).length;
      const linked = (await linkedEventsOf(this.deps.calendar, item.event)).length;
      const parts = [prep ? plural(prep, "prep task") : "", linked ? plural(linked, "linked event") : ""].filter(Boolean);
      if (parts.length) also = `Also moves ${parts.join(" and ")}.`;
    }

    const token = this.token();
    const stored = item.kind === "event" ? item.event : item.task;
    await this.deps.state.update((s) => {
      s.pendingChanges[token] = { kind, id, changes: checked.changes, stamp: stampOf(stored), by: screen, at: this.now().toISOString() };
    });
    return { outcome: "done", preview: { token, lines: previewLines(plan.change), also } };
  }

  /**
   * A change heard in Home's box (#80), already checked by capture: each
   * item it could mean gets the same checks and preview as the Change
   * button, each under its own token, and nothing is written until Apply.
   * One left: preview it. Several: the person picks. None: say why. No
   * Claude call here. Logs the outcome and counts only.
   */
  async previewHeard(heard: HeardChangeOutcome, screen: string): Promise<HeardResult> {
    let result: HeardResult;
    let dropped = 0;
    try {
      if (heard.kind !== "change") {
        result = { outcome: "not-understood", reason: HEARD_MESSAGES[heard.kind] };
      } else if (heard.targets.length > MAX_CHOICES) {
        result = { outcome: "not-understood", reason: TOO_MANY_CHOICES };
      } else {
        const choices: HeardChoice[] = [];
        let reason: string | null = null;
        for (const target of heard.targets) {
          const item = await this.load(target.kind, target.id);
          const r = typeof item === "string" ? null : await this.pendingFor(item, heardAnswer(target.kind, heard.fields), screen);
          if (r && r.outcome === "done" && typeof item !== "string") {
            const stored = item.kind === "event" ? item.event : item.task;
            choices.push({ kind: target.kind, id: target.id, title: stored.title, when: whenOf(item), preview: r.preview });
          } else {
            dropped++;
            if (r && r.outcome === "not-understood" && reason === null) reason = r.reason;
          }
        }
        result =
          choices.length > 0
            ? { outcome: "done", choices }
            : { outcome: "not-understood", reason: heard.targets.length === 1 && reason ? reason : HEARD_MESSAGES["not-found"] };
      }
    } catch (err) {
      this.deps.log.error("board.action_failed", { action: "change-heard", kind: "unknown", screen, error: errorKind(err) });
      result = { outcome: "failed" };
    }
    this.deps.log.info("board.action", {
      action: "change-heard",
      kind: heard.kind,
      outcome: result.outcome,
      screen,
      choices: result.outcome === "done" ? result.choices.length : 0,
      dropped,
    });
    return result;
  }

  async apply(token: string, screen: string): Promise<ChangeResult> {
    return this.run("change-apply", screen, async () => {
      const pending = (await this.deps.state.read()).pendingChanges[token];
      if (!pending || Date.parse(pending.at) + UNDO_WINDOW_MS <= this.now().getTime()) return { outcome: "too-late", kind: pending?.kind };
      const result = await this.write(pending, screen);
      // A preview is used once, whatever happened.
      await this.deps.state.update((s) => {
        delete s.pendingChanges[token];
        if (result.recent) s.recentChanges[result.recent.token] = result.recent.kept;
      });
      return { outcome: result.outcome, kind: pending.kind, token: result.recent?.token };
    });
  }

  async undo(token: string, screen: string): Promise<ChangeResult> {
    return this.run("change-undo", screen, async () => {
      const recent = (await this.deps.state.read()).recentChanges[token];
      if (!recent || Date.parse(recent.at) + UNDO_WINDOW_MS <= this.now().getTime()) return { outcome: "too-late", kind: recent?.kind };
      const result = await this.write(recent, screen, { undo: true });
      await this.deps.state.update((s) => {
        delete s.recentChanges[token];
      });
      return { outcome: result.outcome, kind: recent.kind };
    });
  }

  /**
   * Apply change on a suggestion's Inbox row: `ids` are the row's activity
   * record IDs. Never throws. Logs the action, kind and outcome only.
   */
  async applySuggestion(ids: string[], screen: string): Promise<SuggestionResult> {
    let result: SuggestionResult;
    try {
      result = await this.applySuggestionInner(ids, screen);
    } catch (err) {
      this.deps.log.error("board.action_failed", { action: "suggestion-apply", kind: "event", error: errorKind(err) });
      result = { outcome: "failed" };
    }
    if (result.outcome === "done") this.deps.onChange();
    this.deps.log.info("board.action", { action: "suggestion-apply", kind: "event", outcome: result.outcome });
    return result;
  }

  private async applySuggestionInner(ids: string[], screen: string): Promise<SuggestionResult> {
    if (!this.deps.reader) return { outcome: "not-allowed" };
    const [log, state] = await Promise.all([this.deps.reader.list({ since: suggestionWindow(this.now()) }), this.deps.state.read()]);
    const group = suggestionsOf(log, ids, state.suggestionsDone);
    if (typeof group === "string") return { outcome: group };

    // Worked out from the log, the same way the row shows it.
    const change = combine(group.records);
    const fields = Object.keys(change) as ChangeField[];
    if (fields.length === 0) return { outcome: "nothing-to-do" };
    if (fields.some((f) => !(SUGGESTION_FIELDS as readonly string[]).includes(f))) return { outcome: "not-allowed" };
    // The log keeps details cut short; never write cut text.
    if (change.details && (mayBeCut(change.details.from) || mayBeCut(change.details.to))) {
      return { outcome: "not-allowed", message: "suggestion-too-long" };
    }

    const item = await this.load("event", group.eventId);
    if (typeof item === "string") return { outcome: item };
    if (item.kind !== "event") return { outcome: "not-allowed" };
    // Every changed field must still be as it was when suggested.
    const fresh = fields.every((f) => currentValue(item.event, f as (typeof SUGGESTION_FIELDS)[number]) === change[f]!.from);
    if (!fresh) return { outcome: "stale", message: "suggestion-stale" };

    const to = (f: ChangeField) => (change[f] ? (change[f]!.to ?? "") : null);
    const answer: BoardChangeAnswer = {
      understood: true, reason: "", title: to("title"), date: to("date"), startTime: to("startTime"), endTime: to("endTime"),
      location: to("location"), details: to("details"), dueDate: null,
    };
    // The same checks as a typed change: dates in range, the end after the start.
    const checked = checkAnswer(changeItemOf(item), answer, this.today());
    if (!checked.ok) return { outcome: "not-understood" };

    const at = this.now().toISOString();
    const written = await this.write(
      { kind: "event", id: item.event.id, changes: checked.changes, stamp: stampOf(item.event), by: screen, at },
      screen,
    );
    if (written.outcome !== "done") return { outcome: written.outcome };
    // Done, for every screen. Undo puts the event back but not the suggestion.
    await this.deps.state.update((s) => {
      for (const r of group.records) s.suggestionsDone[r.id] = at;
      if (written.recent) s.recentChanges[written.recent.token] = written.recent.kept;
    });
    return { outcome: "done", ...(written.recent ? { token: written.recent.token } : {}) };
  }

  private async run(action: string, screen: string, body: () => Promise<ChangeResult & { kind?: string }>): Promise<ChangeResult> {
    let result: ChangeResult & { kind?: string };
    try {
      result = await body();
    } catch (err) {
      this.deps.log.error("board.action_failed", { action, screen, error: errorKind(err) });
      return { outcome: "failed" };
    }
    if (result.outcome === "done") this.deps.onChange();
    this.log(action, result.kind ?? "unknown", result.outcome, screen);
    return { outcome: result.outcome, ...(result.token ? { token: result.token } : {}) };
  }

  /** Writes the event's description, or the task's notes, back as `text`, if it isn't already. */
  private async restoreText(kept: KeptChange, text: string): Promise<void> {
    const now = await this.load(kept.kind, kept.id);
    if (typeof now === "string") return;
    if (now.kind === "task") {
      if (now.task.notes !== text) await this.deps.tasks.editOnBoard(now.task.id, { notes: text });
      return;
    }
    const { id: _id, proposed: _p, createdByService: _c, createdAt: _a, about: _about, ...fields } = now.event;
    if (fields.details !== text) await this.deps.calendar.editOnBoard(now.event.id, fields, { restoreDescription: text });
  }

  /**
   * Re-fetches the item, refuses if it changed since `kept.stamp`, then
   * writes the change through the engine. For Apply, also returns what Undo
   * needs: the values from before, and the item's stamp just after.
   */
  private async write(
    kept: KeptChange,
    screen: string,
    options: { undo?: boolean } = {},
  ): Promise<{ outcome: ActionOutcome; recent?: { token: string; kept: KeptChange } }> {
    const item = await this.load(kept.kind, kept.id);
    if (typeof item === "string") return { outcome: item };
    const before = item.kind === "event" ? item.event : item.task;
    if (stampOf(before) !== kept.stamp) return { outcome: "stale" };

    const changes = kept.changes as ItemChanges;
    const plan = item.kind === "event" ? planEventChange(item.event, changes) : planTaskChange(item.task, changes, "board");
    const result = await applyBoardChange({
      kind: kept.kind,
      id: kept.id,
      changes,
      by: screen,
      today: this.today(),
      tasks: this.deps.tasks,
      calendar: this.deps.calendar,
      log: this.deps.log,
    });
    if (result.outcome === "gone") return { outcome: "not-found" };
    if (result.outcome === "no-change" || !plan) return { outcome: "nothing-to-do" };
    await this.deps.activity?.record(options.undo ? result.activity.map((a) => ({ ...a, reason: UNDONE_REASON })) : result.activity);
    if (options.undo) {
      // The engine added a history line for the Undo; put the text back exactly as it was before the change.
      if (kept.restore !== undefined) await this.restoreText(kept, kept.restore);
      return { outcome: "done" };
    }

    const after = await this.load(kept.kind, kept.id);
    if (typeof after === "string") return { outcome: "done" };
    const token = this.token();
    return {
      outcome: "done",
      recent: {
        token,
        kept: {
          kind: kept.kind,
          id: kept.id,
          changes: undoOf(item, plan.change),
          restore: item.kind === "event" ? item.event.details : item.task.notes,
          stamp: stampOf(after.kind === "event" ? after.event : after.task),
          by: screen,
          at: this.now().toISOString(),
        },
      },
    };
  }
}
