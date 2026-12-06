import { eventEntry, taskEntry, type ActivityEntry, type ActivityReader, type ActivityRecorder } from "../activity/log.js";
import { joinAbout, NOTE_PREFIX } from "../integrations/eventDescription.js";
import { isMoveProject, PROJECTS, type CalendarStore, type MoveProject, type TaskStore } from "../integrations/types.js";
import { errorKind, type Logger } from "../log.js";
import { suggestionsOf, suggestionWindow } from "./change.js";
import { BoardConvert } from "./convert.js";
import { NOTE_MAX, RECORD_ID, UNDO_WINDOW_MS, type ActionOutcome } from "./shared.js";
import { confirmKey, type BoardStateService } from "./state.js";

/**
 * What a screen can do. Every action re-fetches the item by its real ID and
 * decides from what the store says now; nothing about the item (title, who
 * made it) is taken from the request.
 *
 * - complete: any open task in the family's projects, people's own too.
 * - undo: re-open a task ticked off on the board in the last 10 minutes.
 * - confirm: take the Proposed label off a task, or the proposed marker off
 *   a Family Board event (the Inbox's Keep).
 * - unconfirm: Keep's Undo. Puts the Proposed label or marker back, only
 *   on an item confirmed on the board in the last 10 minutes, and only on
 *   Family Board's own items (the stores refuse anyone else's).
 * - Confirm and dismiss are recorded in the activity log (so the Inbox can
 *   clear them). A tick is recorded only on a Proposed task, "Done before
 *   it was checked", and so is its Undo (#104). Other ticks, notes, claims
 *   and Shopping aren't.
 * - Keep or Remove on a task that's already completed or gone says
 *   "already-done", so the Inbox can say so and drop the row (#104).
 * - undismiss: Remove's Undo (#35). Re-opens the task (its "Dismissed from
 *   the board" comment stays) or brings the event back, only
 *   for an item dismissed on the board in the last 10 minutes.
 * - dismiss: Family Board items only. A task is completed with the comment
 *   "Dismissed from the board"; an event is deleted (Google keeps it in the
 *   bin for 30 days). Anything a person made is refused.
 *
 * A person's own actions on the signed-in board (approved 23 Nov 2026):
 * these are that person's edits, so they work on items anyone made. The
 * automated jobs (email, voice, share) stay limited to the service's items.
 * - note: a note on a task (a Todoist comment, so the task itself is
 *   unchanged, plus a copy in board state to show on the board) or on an
 *   event (added to the end of its description, nothing else touched).
 * - claim: "I'll do it". A Family Board task records who in its "For:" line;
 *   a task a person made gets a comment, and the claim is kept in board state.
 * - about: "Who's it about?" on an event (#132, approved 26 Nov 2026): sets or
 *   clears the About line on any event, one at a time, and nothing else on
 *   it. The route has already checked the names against the household's.
 *   "unabout" is its Undo, for 10 minutes, and refuses if the About line has
 *   changed since.
 * - move: a task between Admin, Home and Kids (#168, approved 26 Nov 2026),
 *   on any task, one at a time, and nothing else on it changes. Never into
 *   or out of Shopping. "unmove" is its Undo, for 10 minutes, and refuses if
 *   the task has moved again since.
 * - delete: Shopping items only, for good. What it was is kept for 10
 *   minutes so "restore" can put it back.
 *
 * markSeen (the Inbox's Seen and "Seen all new") only writes board state,
 * never Todoist or the calendar. So does ignoreSuggestion (the Inbox's
 * Ignore on a suggested change, #82): no activity record, nothing written to
 * the event. Applying a suggestion is in board/change.ts.
 */

export type ActionName = "complete" | "undo" | "confirm" | "unconfirm" | "dismiss" | "undismiss" | "note" | "claim" | "delete" | "restore" | "about" | "unabout" | "move" | "unmove";
export const ACTIONS: readonly ActionName[] = ["complete", "undo", "confirm", "unconfirm", "dismiss", "undismiss", "note", "claim", "delete", "restore", "about", "unabout", "move", "unmove"];

/** The most activity records one Seen or "Seen all new" can mark. */
export const SEEN_MAX = 500;
export { RECORD_ID };

/** Extra input some actions need, already validated by the route. */
export interface ActionInput {
  /** note: the text, 1 to 500 characters. */
  text?: string;
  /** claim: who, one of the board's people. */
  name?: string;
  /** claim: let go of it, so nobody is doing it (#110). Instead of `name`. */
  release?: boolean;
  /** about: who the event is about, each one of the household's names. Empty means nobody in particular. */
  names?: string[];
  /** move: the project to move the task to. */
  project?: MoveProject;
}

export const CLAIM_CHANGED = "Claim changed on the board";
export const ABOUT_CHANGED = "About changed on the board";
export const PROJECT_CHANGED = "Moved on the board";

export { NOTE_PREFIX };
export { NOTE_MAX };

/** "Note from the board (Kitchen, 23 Nov): leave by 15:00" */
export function noteParagraph(screen: string, date: Date, timeZone: string, text: string): string {
  const day = new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short" }).format(date);
  return `${NOTE_PREFIX} (${screen}, ${day}): ${text}`;
}

export type { ActionOutcome };

const STATUS: Record<ActionOutcome, number> = {
  done: 200,
  "nothing-to-do": 200,
  "already-done": 200,
  "not-found": 404,
  "not-allowed": 403,
  "too-late": 409,
  failed: 502,
  stale: 409,
  "too-many": 429,
  "not-understood": 422,
};
export const statusFor = (o: ActionOutcome) => STATUS[o];

export const DISMISS_COMMENT = "Dismissed from the board";
/** The activity record's reason when a Proposed task is ticked done (#104). */
export const DONE_UNCHECKED = "Done before it was checked";
export const DISMISS_UNDONE = "Removal undone, so it's back to check";
export const TICK_UNDONE = "Tick undone, so it's back to check";

export class BoardActions {
  constructor(
    private readonly deps: {
      tasks: TaskStore;
      calendar: CalendarStore;
      state: BoardStateService;
      log: Logger;
      /** Called after anything changes, to clear the board's cache. */
      onChange: () => void;
      now?: () => Date;
      timeZone?: string;
      /** Records confirms and dismisses, for the Inbox. Optional: without it nothing is recorded. */
      activity?: ActivityRecorder;
      /** The activity log read back, to check what Ignore is sent. Without it, Ignore refuses. */
      reader?: Pick<ActivityReader, "list">;
    },
  ) {
    this.convert = new BoardConvert({
      tasks: deps.tasks,
      calendar: deps.calendar,
      state: deps.state,
      log: deps.log,
      onChange: deps.onChange,
      now: () => this.now(),
      timeZone: deps.timeZone ?? "Europe/London",
      activity: deps.activity,
    });
  }

  /** Turning a task into an event, or an event into a task (#162). See board/convert.ts. */
  readonly convert: BoardConvert;

  async run(action: ActionName, kind: "task" | "event", id: string, screen: string, input: ActionInput = {}): Promise<ActionOutcome> {
    return (await this.runWithResult(action, kind, id, screen, input)).outcome;
  }

  /** As run, and for "restore" also the ID the Shopping item came back with (it's a new task). */
  async runWithResult(
    action: ActionName,
    kind: "task" | "event",
    id: string,
    screen: string,
    input: ActionInput = {},
  ): Promise<{ outcome: ActionOutcome; id?: string }> {
    let result: ActionOutcome | { outcome: ActionOutcome; id: string };
    try {
      result = await this.dispatch(action, kind, id, screen, input);
    } catch (err) {
      this.deps.log.error("board.action_failed", { action, kind, screen, error: errorKind(err) });
      return { outcome: "failed" };
    }
    const outcome = typeof result === "string" ? result : result.outcome;
    // "already-done": the store changed without the board knowing, so its cache is stale too.
    if (outcome === "done" || outcome === "already-done") this.deps.onChange();
    this.deps.log.info("board.action", { action, kind, outcome, screen });
    return typeof result === "string" ? { outcome } : result;
  }

  /** Never throws (see ActivityRecorder). */
  private async record(entry: ActivityEntry): Promise<void> {
    await this.deps.activity?.record([entry]);
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** So Keep can be undone for 10 minutes. */
  private async rememberConfirm(kind: "task" | "event", id: string): Promise<void> {
    await this.deps.state.update((s) => {
      s.recentlyConfirmed[confirmKey(kind, id)] = this.now().toISOString();
    });
  }

  /** So Dismiss can be undone for 10 minutes. */
  private async rememberDismiss(kind: "task" | "event", id: string): Promise<void> {
    await this.deps.state.update((s) => {
      s.recentlyDismissed[confirmKey(kind, id)] = this.now().toISOString();
    });
  }

  /**
   * The Inbox's Seen and "Seen all new": marks these activity records seen,
   * for every screen. Only board state changes. IDs that don't look like
   * record IDs are ignored; nothing else is checked, because a Seen mark
   * only hides a New, Changed or "Couldn't add" row, none of which can be
   * acted on (a "Couldn't add" row has no item).
   */
  async markSeen(records: string[], screen: string, action: "inbox-seen" | "inbox-seen-all"): Promise<ActionOutcome> {
    const ids = [...new Set(records.filter((r) => RECORD_ID.test(r)))].slice(0, SEEN_MAX);
    let outcome: ActionOutcome;
    if (ids.length === 0) {
      outcome = "nothing-to-do";
    } else {
      try {
        const at = this.now().toISOString();
        await this.deps.state.update((s) => {
          for (const id of ids) s.inboxSeen[id] = at;
        });
        outcome = "done";
      } catch (err) {
        this.deps.log.error("board.action_failed", { action, screen, error: errorKind(err) });
        return "failed";
      }
    }
    if (outcome === "done") this.deps.onChange();
    this.deps.log.info("board.action", { action, outcome, screen, count: ids.length });
    return outcome;
  }

  /**
   * The Inbox's Ignore on a suggested change: `records` are the row's
   * activity record IDs. They must all be `suggested` records for one event
   * (checked against the log); they're marked done in board state and the
   * row goes. Nothing else is written. The same suggestion arriving again
   * isn't recorded again (changes/suggest.ts), so it stays ignored; a
   * different one shows. Logs the action, kind and outcome only.
   */
  async ignoreSuggestion(records: string[]): Promise<ActionOutcome> {
    let outcome: ActionOutcome;
    try {
      outcome = await this.ignoreInner(records);
    } catch (err) {
      this.deps.log.error("board.action_failed", { action: "suggestion-ignore", kind: "event", error: errorKind(err) });
      outcome = "failed";
    }
    if (outcome === "done") this.deps.onChange();
    this.deps.log.info("board.action", { action: "suggestion-ignore", kind: "event", outcome });
    return outcome;
  }

  private async ignoreInner(ids: string[]): Promise<ActionOutcome> {
    const { reader, state } = this.deps;
    if (!reader) return "not-allowed";
    const [log, now] = await Promise.all([reader.list({ since: suggestionWindow(this.now()) }), state.read()]);
    const group = suggestionsOf(log, ids, now.suggestionsDone);
    if (typeof group === "string") return group;
    const at = this.now().toISOString();
    await state.update((s) => {
      for (const r of group.records) s.suggestionsDone[r.id] = at;
    });
    return "done";
  }

  /** Adds a Shopping item from the board: a plain item, not Proposed. */
  async addShopping(title: string, screen: string): Promise<{ outcome: ActionOutcome; id?: string }> {
    let id: string;
    try {
      ({ id } = await this.deps.tasks.add(
        { title, dueDate: null, project: "Shopping", about: null, assignee: null, notes: "" },
        { proposed: false },
      ));
    } catch (err) {
      this.deps.log.error("board.action_failed", { action: "add", kind: "task", screen, error: errorKind(err) });
      return { outcome: "failed" };
    }
    this.deps.onChange();
    this.deps.log.info("board.action", { action: "add", kind: "task", outcome: "done", screen });
    return { outcome: "done", id };
  }

  private async dispatch(
    action: ActionName,
    kind: "task" | "event",
    id: string,
    screen: string,
    input: ActionInput,
  ): Promise<ActionOutcome | { outcome: ActionOutcome; id: string }> {
    const { tasks, calendar, state } = this.deps;

    if (["complete", "undo", "claim", "delete", "restore", "move", "unmove"].includes(action)) {
      if (kind !== "task") return "not-allowed";
    }
    if (["about", "unabout"].includes(action) && kind !== "event") return "not-allowed";
    const inFamily = (project: string) => (PROJECTS as readonly string[]).includes(project);

    switch (action) {
      case "complete": {
        const task = await tasks.get(id);
        if (!task) return "not-found";
        // Only the family's projects: the board can't reach the rest of the Todoist account.
        if (!(PROJECTS as readonly string[]).includes(task.project)) return "not-allowed";
        await tasks.complete(id);
        await state.update((s) => {
          s.recentlyCompleted[id] = this.now().toISOString();
        });
        if (task.proposed) await this.record({ ...taskEntry("completed", task, { type: "board", label: screen }), reason: DONE_UNCHECKED });
        return "done";
      }

      case "undo": {
        const at = (await state.read()).recentlyCompleted[id];
        if (!at || Date.parse(at) + UNDO_WINDOW_MS <= this.now().getTime()) return "too-late";
        await tasks.reopen(id);
        await state.update((s) => {
          delete s.recentlyCompleted[id];
        });
        const reopened = await tasks.get(id);
        if (reopened?.proposed) await this.record({ ...taskEntry("reopened", reopened, { type: "board", label: screen }), reason: TICK_UNDONE });
        return "done";
      }

      case "confirm": {
        if (kind === "task") {
          const task = await tasks.get(id);
          if (!task) return "already-done";
          if (!(PROJECTS as readonly string[]).includes(task.project)) return "not-allowed";
          if (!task.proposed) return "nothing-to-do";
          await tasks.confirm(id);
          await this.rememberConfirm(kind, id);
          await this.record(taskEntry("confirmed", task, { type: "board", label: screen }));
          return "done";
        }
        const event = await calendar.get(id);
        if (!event) return "not-found";
        if (!event.createdByService) return "not-allowed";
        if (!event.proposed) return "nothing-to-do";
        const { id: _id, proposed: _p, createdByService: _c, createdAt: _a, ...fields } = event;
        const confirmed = await calendar.update(id, fields, { proposed: false });
        await this.rememberConfirm(kind, id);
        await this.record(eventEntry("confirmed", confirmed, { type: "board", label: screen }));
        return "done";
      }

      case "unconfirm": {
        const key = confirmKey(kind, id);
        const at = (await state.read()).recentlyConfirmed[key];
        if (!at || Date.parse(at) + UNDO_WINDOW_MS <= this.now().getTime()) return "too-late";
        if (kind === "task") {
          const task = await tasks.get(id);
          if (!task) return "not-found";
          if (!task.createdByService) return "not-allowed";
          if (!task.proposed) await tasks.update(id, {}, { proposed: true });
        } else {
          const event = await calendar.get(id);
          if (!event) return "not-found";
          if (!event.createdByService) return "not-allowed";
          if (!event.proposed) {
            const { id: _id, proposed: _p, createdByService: _c, createdAt: _a, ...fields } = event;
            await calendar.update(id, fields, { proposed: true });
          }
        }
        await state.update((s) => {
          delete s.recentlyConfirmed[key];
        });
        return "done";
      }

      case "dismiss": {
        if (kind === "task") {
          const task = await tasks.get(id);
          if (!task) return "already-done";
          if (!task.createdByService) return "not-allowed";
          await tasks.addComment(id, DISMISS_COMMENT);
          await tasks.complete(id);
          await this.rememberDismiss(kind, id);
          await this.record(taskEntry("dismissed", task, { type: "board", label: screen }));
          return "done";
        }
        const event = await calendar.get(id);
        if (!event) return "not-found";
        if (!event.createdByService) return "not-allowed";
        await calendar.remove(id);
        await this.rememberDismiss(kind, id);
        await this.record(eventEntry("dismissed", event, { type: "board", label: screen }));
        return "done";
      }

      case "undismiss": {
        const key = confirmKey(kind, id);
        const at = (await state.read()).recentlyDismissed[key];
        if (!at || Date.parse(at) + UNDO_WINDOW_MS <= this.now().getTime()) return "too-late";
        if (kind === "task") {
          // The "Dismissed from the board" comment stays, as a record.
          await tasks.reopen(id);
          const task = await tasks.get(id);
          if (task?.proposed) await this.record({ ...taskEntry("reopened", task, { type: "board", label: screen }), reason: DISMISS_UNDONE });
        } else {
          // It was Family Board's own when dismissed, and restore checks that again.
          const event = await calendar.restore(id);
          if (!event) return "not-found";
          if (event.proposed) await this.record({ ...eventEntry("reopened", event, { type: "board", label: screen }), reason: DISMISS_UNDONE });
        }
        await state.update((s) => {
          delete s.recentlyDismissed[key];
        });
        return "done";
      }

      case "note": {
        const text = (input.text ?? "").trim();
        if (!text || text.length > NOTE_MAX) return "not-allowed";
        const paragraph = noteParagraph(screen, this.now(), this.deps.timeZone ?? "Europe/London", text);
        if (kind === "task") {
          const task = await tasks.get(id);
          if (!task) return "not-found";
          if (!inFamily(task.project)) return "not-allowed";
          await tasks.addComment(id, paragraph);
          await state.update((s) => {
            s.notes[id] = [...(s.notes[id] ?? []), { text, by: screen, at: this.now().toISOString() }];
          });
          return "done";
        }
        const event = await calendar.get(id);
        if (!event) return "not-found";
        await calendar.appendNote(id, paragraph);
        return "done";
      }

      case "claim": {
        const name = input.release ? null : (input.name ?? null);
        if (!name && !input.release) return "not-allowed";
        const task = await tasks.get(id);
        if (!task) return "not-found";
        if (!inFamily(task.project) || task.project === "Shopping") return "not-allowed";
        const boardClaim = (await state.read()).claims[id]?.name;
        const current = task.createdByService ? task.assignee : (boardClaim ?? null);
        // A person's task with someone on it that the board didn't record isn't the board's to change.
        if (!task.createdByService && task.assignee && !boardClaim) return "nothing-to-do";
        if (current === name) return "nothing-to-do";
        if (task.createdByService) {
          await tasks.update(id, { assignee: name }, { proposed: task.proposed });
        } else {
          // One short comment per change, saying who it is now, so the thread reads in order.
          await tasks.addComment(
            id,
            name
              ? current
                ? `${name} is doing this now, not ${current} (said on the board)`
                : `${name} is doing this (said on the board)`
              : `${current} isn't doing this now (said on the board)`,
          );
          await state.update((s) => {
            if (name) s.claims[id] = { name, at: this.now().toISOString() };
            else delete s.claims[id];
          });
        }
        if (current) await this.record({ ...taskEntry("claim_changed", task, { type: "board", label: screen }), reason: CLAIM_CHANGED });
        return "done";
      }

      case "about": {
        const next = joinAbout(input.names ?? []);
        const event = await calendar.get(id);
        if (!event) return "not-found";
        const previous = event.about || null;
        if (previous === next) return "nothing-to-do";
        await calendar.setAbout(id, next);
        await state.update((s) => {
          s.recentAbout[id] = { previous, now: next, at: this.now().toISOString() };
        });
        await this.record({ ...eventEntry("about_changed", event, { type: "board", label: screen }), reason: ABOUT_CHANGED });
        return "done";
      }

      case "unabout": {
        const kept = (await state.read()).recentAbout[id];
        if (!kept || Date.parse(kept.at) + UNDO_WINDOW_MS <= this.now().getTime()) return "too-late";
        const event = await calendar.get(id);
        if (!event) return "not-found";
        // Someone changed it again since: that's theirs to keep.
        if ((event.about || null) !== kept.now) return "stale";
        await calendar.setAbout(id, kept.previous);
        await state.update((s) => {
          delete s.recentAbout[id];
        });
        return "done";
      }

      case "move": {
        const to = input.project;
        if (!to || !isMoveProject(to)) return "not-allowed";
        const task = await tasks.get(id);
        if (!task) return "not-found";
        // Only between Admin, Home and Kids: never Shopping, never the rest of the account.
        if (!isMoveProject(task.project)) return "not-allowed";
        if (task.project === to) return "nothing-to-do";
        const moved = await tasks.moveOnBoard(id, to);
        await state.update((s) => {
          s.recentMoves[id] = { from: task.project, to, at: this.now().toISOString() };
        });
        await this.record({ ...taskEntry("project_changed", moved, { type: "board", label: screen }), reason: PROJECT_CHANGED });
        return "done";
      }

      case "unmove": {
        const kept = (await state.read()).recentMoves[id];
        if (!kept || Date.parse(kept.at) + UNDO_WINDOW_MS <= this.now().getTime()) return "too-late";
        const task = await tasks.get(id);
        if (!task) return "not-found";
        // Someone moved it again since: that's theirs to keep.
        if (task.project !== kept.to || !isMoveProject(kept.from)) return "stale";
        await tasks.moveOnBoard(id, kept.from);
        await state.update((s) => {
          delete s.recentMoves[id];
        });
        return "done";
      }

      case "delete": {
        const task = await tasks.get(id);
        if (!task) return "not-found";
        // Deleting is for good, so only the shopping list, where it's what people expect.
        if (task.project !== "Shopping") return "not-allowed";
        await state.update((s) => {
          s.recentlyDeleted[id] = { title: task.title, notes: task.notes, at: this.now().toISOString() };
        });
        await tasks.deleteTask(id);
        return "done";
      }

      case "restore": {
        const gone = (await state.read()).recentlyDeleted[id];
        if (!gone || Date.parse(gone.at) + UNDO_WINDOW_MS <= this.now().getTime()) return "too-late";
        const back = await tasks.add(
          { title: gone.title, dueDate: null, project: "Shopping", about: null, assignee: null, notes: gone.notes },
          { proposed: false },
        );
        await state.update((s) => {
          delete s.recentlyDeleted[id];
        });
        return { outcome: "done", id: back.id };
      }
    }
  }
}
