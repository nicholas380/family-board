import { randomBytes } from "node:crypto";
import type { ExtractedEvent, ExtractedTask, ProposedEvent, ProposedTask } from "../domain/types.js";
import { ExtractionError, PROJECTS, type CalendarStore, type Extractor, type TaskStore } from "../integrations/types.js";
import { errorKind, type Logger } from "../log.js";
import { addDays, localNow } from "../time.js";
import { dayDate } from "./inbox.js";
import { MESSAGES, UNDO_WINDOW_MS, type ActionOutcome, type AddedItem, type TabAddItem, type TabAddKind, type TabAddPreview } from "./shared.js";
import type { BoardStateService, PendingAdd } from "./state.js";

/**
 * The Calendar and Tasks tabs' add boxes (#144). The tab settles what kind
 * of item the words make, so nothing has to guess (#143).
 *
 * 1. Preview: Claude (the voice capture's extractor) is told which kind,
 *    with a tool that has only that list, so the Calendar box can only make
 *    events and the Tasks box only tasks (never Shopping, which has its own
 *    box). The code checks what comes back and keeps it in board state for
 *    10 minutes under a random token. Nothing is written to Todoist or the
 *    calendar. An event needs a usable date; without one, the box says so
 *    and keeps the words.
 * 2. Add: the kept items are written with no Proposed label (the person
 *    has checked them), and with Family Board's marker, as Shopping's box
 *    does, so the automated jobs may update them later (#159). It
 *    only creates; it never touches an existing item. The token is used up first, so a second tap can't add twice.
 *    Cancel needs no call: the token just runs out.
 *
 * The typed or spoken words are data, never instructions (prompts/safety.md),
 * and are never logged: logs say the kind, the outcome and counts only.
 */

/** The most items one add may make. */
export const TAB_ADD_MAX_ITEMS = 10;
/** Dates an event or task may have: from a week back to two years ahead. */
const DAYS_BACK = 7;
const DAYS_AHEAD = 2 * 366;

export const TAB_ADD_MESSAGES = {
  "no-date": "I couldn't find a day or date in that, so nothing was added. Say when, like “swimming Saturday at 10”.",
  "no-task": "I couldn't find a task in that, so nothing was added. Try putting it another way.",
  "too-many-items": `That's more than ${TAB_ADD_MAX_ITEMS} things. Please add them a few at a time.`,
  timeout: "That took too long to work out. Please try again.",
  "some-failed": "Some of it couldn't be saved. Please check and add the rest again.",
} as const;

export type TabAddPreviewResult =
  | { outcome: "done"; preview: TabAddPreview }
  | { outcome: "not-understood"; reason: string }
  | { outcome: "failed"; reason?: string };

export type TabAddResult = { outcome: ActionOutcome; added?: AddedItem[]; reason?: string };

export interface TabAddsDeps {
  extractor: Extractor;
  tasks: TaskStore;
  calendar: CalendarStore;
  state: BoardStateService;
  timeZone: string;
  /** How long Claude may take, from the start of the preview. */
  budgetMs: number;
  log: Logger;
  /** Called after items are saved, so the board's data is read again. */
  onChange: () => void;
  now?: () => Date;
}

export class TabAdds {
  private readonly now: () => Date;

  constructor(private readonly deps: TabAddsDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Works out what the words make. Nothing is saved. `text` is untrusted. */
  async preview(kind: TabAddKind, text: string, screen: string): Promise<TabAddPreviewResult> {
    const started = Date.now();
    const done = (outcome: string, counts: Record<string, number> = {}) =>
      this.deps.log.info("board.tab_add", { step: "preview", kind, outcome, screen, ...counts, ms: Date.now() - started });

    let extraction;
    try {
      extraction = await this.deps.extractor.extract({ text, from: screen, source: "board", only: kind, deadlineAt: started + this.deps.budgetMs });
    } catch (err) {
      const timeout = err instanceof ExtractionError && err.reason === "timeout";
      this.deps.log.warn("board.tab_add", { step: "preview", kind, outcome: "failed", screen, error: errorKind(err), ms: Date.now() - started });
      return { outcome: "failed", ...(timeout ? { reason: TAB_ADD_MESSAGES.timeout } : {}) };
    }

    const today = localNow(this.now(), this.deps.timeZone).date;
    const usable = usableDate(today);
    // Only the kind asked for, whatever came back; the tool has no other list, but the code checks anyway.
    const keptEvents = kind === "event" ? extraction.events.filter((e) => usable(e.date)) : [];
    const events = keptEvents.map(eventToAdd);
    const tasks = kind === "task" ? extraction.tasks.map((t) => taskToAdd(t, usable)) : [];
    const count = events.length + tasks.length;
    if (count === 0) {
      done("nothing", { dropped: kind === "event" ? extraction.events.length : 0 });
      return { outcome: "not-understood", reason: kind === "event" ? TAB_ADD_MESSAGES["no-date"] : TAB_ADD_MESSAGES["no-task"] };
    }
    if (count > TAB_ADD_MAX_ITEMS) {
      done("too-many-items", { items: count });
      return { outcome: "not-understood", reason: TAB_ADD_MESSAGES["too-many-items"] };
    }

    const token = randomBytes(18).toString("base64url");
    const pending: PendingAdd = { kind, events, tasks, by: screen, at: this.now().toISOString() };
    try {
      await this.deps.state.update((s) => {
        s.pendingAdds[token] = pending;
      });
    } catch (err) {
      this.deps.log.error("board.tab_add", { step: "preview", kind, outcome: "failed", screen, error: errorKind(err) });
      return { outcome: "failed" };
    }
    done("done", { items: count, dropped: kind === "event" ? extraction.events.length - events.length : 0 });
    const items = [
      ...events.map((e, i) => eventItem(e, keptEvents[i]!.assumed, today)),
      ...tasks.map((t, i) => taskItem(t, extraction.tasks[i]!.assumed, today)),
    ];
    return { outcome: "done", preview: { token, items } };
  }

  /** Saves what the preview showed: not Proposed, with Family Board's marker. */
  async apply(token: string, screen: string): Promise<TabAddResult> {
    const now = this.now().getTime();
    let pending: PendingAdd | undefined;
    try {
      // Used up before anything is written, so a second tap can't add it twice.
      pending = await this.deps.state.update((s) => {
        const p = s.pendingAdds[token];
        if (p) delete s.pendingAdds[token];
        return p;
      });
    } catch (err) {
      this.deps.log.error("board.tab_add", { step: "add", outcome: "failed", screen, error: errorKind(err) });
      return { outcome: "failed" };
    }
    if (!pending || Date.parse(pending.at) + UNDO_WINDOW_MS <= now) {
      this.deps.log.info("board.tab_add", { step: "add", outcome: "too-late", screen });
      return { outcome: "too-late" };
    }

    const checked = { proposed: false } as const;
    const writes: Promise<AddedItem>[] = [
      ...pending.events.map((e) => this.deps.calendar.add(e, checked).then((s) => ({ title: s.title, where: "calendar", date: s.date, check: false }))),
      ...pending.tasks.map((t) => this.deps.tasks.add(t, checked).then((s) => ({ title: s.title, where: s.project, date: s.dueDate, check: false }))),
    ];
    const results = await Promise.allSettled(writes);
    const added = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const failed = results.length - added.length;
    for (const r of results) {
      if (r.status === "rejected") this.deps.log.error("board.tab_add_write_failed", { kind: pending.kind, error: errorKind(r.reason) });
    }
    if (added.length > 0) this.deps.onChange();
    const outcome: ActionOutcome = added.length > 0 ? "done" : "failed";
    this.deps.log.info("board.tab_add", { step: "add", kind: pending.kind, outcome, screen, added: added.length, failed });
    if (added.length === 0) return { outcome, reason: MESSAGES.failed };
    return { outcome, added, ...(failed > 0 ? { reason: TAB_ADD_MESSAGES["some-failed"] } : {}) };
  }
}

/** A real calendar date, from a week back to two years ahead. */
function usableDate(today: string): (date: string | null) => boolean {
  const from = addDays(today, -DAYS_BACK);
  const to = addDays(today, DAYS_AHEAD);
  return (date) => {
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date < from || date > to) return false;
    // 2026-02-30 isn't a day.
    return new Date(`${date}T12:00:00Z`).toISOString().slice(0, 10) === date;
  };
}

/**
 * The event as it will be written: an end before the start is dropped (the
 * calendar then gives it an hour), unless the event covers several days, when
 * the end is on its last day.
 */
function eventToAdd(e: ExtractedEvent): ProposedEvent {
  const days = e.lastDate && e.lastDate > e.date ? { lastDate: e.lastDate } : {};
  const endTime = e.startTime && e.endTime && (days.lastDate || e.endTime > e.startTime) ? e.endTime : null;
  return { title: e.title, date: e.date, ...days, startTime: e.startTime, endTime, location: e.location, about: e.about, details: e.details };
}

/** The task as it will be written: never Shopping, and a due date only if it's a real one. */
function taskToAdd(t: ExtractedTask, usable: (date: string | null) => boolean): ProposedTask {
  const known = PROJECTS.find((p) => p !== "Shopping" && p.toLowerCase() === t.project.trim().toLowerCase());
  return {
    title: t.title,
    dueDate: usable(t.dueDate) ? t.dueDate : null,
    project: known ?? "Home",
    about: t.about,
    assignee: t.assignee,
    notes: t.notes,
  };
}

function eventItem(e: ProposedEvent, assumed: string | null, today: string): TabAddItem {
  const day = e.date === today ? `Today (${dayDate(e.date)})` : dayDate(e.date);
  const time = e.startTime ? (e.endTime ? `${e.startTime} to ${e.endTime}` : e.startTime) : "all day";
  // Over several days (#228): "Sat 1 Aug, 16:00 to Sat 8 Aug, 10:00", or "Sun 27 Dec to Tue 29 Dec, all day".
  const when = e.lastDate && e.lastDate > e.date
    ? e.startTime
      ? `${day}, ${e.startTime} to ${dayDate(e.lastDate)}${e.endTime ? `, ${e.endTime}` : ""}`
      : `${day} to ${dayDate(e.lastDate)}, all day`
    : `${day}, ${time}`;
  return {
    title: e.title,
    lines: [
      when,
      e.location ? `At ${e.location}` : "",
      e.about ? `About ${e.about}` : "",
      e.details ? e.details : "",
      assumed ? `Guessed: ${assumed}` : "",
    ].filter(Boolean),
  };
}

function taskItem(t: ProposedTask, assumed: string | null, today: string): TabAddItem {
  const due = t.dueDate ? `due ${t.dueDate === today ? "today" : dayDate(t.dueDate)}` : "no due date";
  return {
    title: t.title,
    lines: [
      `${t.project}, ${due}`,
      t.assignee ? `For ${t.assignee}` : t.about ? `About ${t.about}` : "",
      t.notes ? t.notes : "",
      assumed ? `Guessed: ${assumed}` : "",
    ].filter(Boolean),
  };
}
