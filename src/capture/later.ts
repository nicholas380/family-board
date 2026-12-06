import { randomUUID } from "node:crypto";
import { eventEntry, taskEntry, type ActivityEntry, type ActivityRecorder } from "../activity/log.js";
import { abortable } from "../abort.js";
import type { IsoDate, QuickHeard } from "../domain/types.js";
import type {
  CalendarStore,
  CaptureQueue,
  LaterCaptureJob,
  LaterRecord,
  LaterStatus,
  LaterStore,
  TaskStore,
} from "../integrations/types.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";
import { localNow, spokenDate, spokenDays } from "../time.js";
import type { CaptureInput, CaptureOptions, CaptureOutcome } from "./service.js";

/**
 * An Alexa capture that finishes in the background (#143).
 *
 * Alexa gives a skill 8 seconds, and a calendar request can take Claude
 * longer than the 5 it can have. So when Claude hasn't answered within
 * HAND_OFF_AFTER_MS:
 *
 * 1. The capture (capture/service.ts) saves the words to Needs sorting, as
 *    before, and `start` records the capture here and queues it (Cloud
 *    Tasks). Alexa asks "I'll add swimming on Saturday to the calendar, OK?",
 *    built from a quick check that ran alongside (`question`).
 * 2. The queue calls /jobs/capture, which `run`s the whole capture again
 *    with a 20-second budget. It saves straight away, without waiting for
 *    the answer, so nothing is lost if nobody answers. Once it has saved
 *    something, it removes the Needs sorting task it was given.
 * 3. "Yes" `waitFor`s the result and Alexa reads it back as usual.
 *    "No" `cancel`s: everything this capture added, and the Needs sorting
 *    task, is taken off. If the job is still running, it takes off what it
 *    adds when it finishes.
 *
 * A slow ChatGPT capture (#183) is handed off the same way, with a longer
 * budget (`chatBudgetMs`) and no question, so there's no yes or no.
 *
 * Only items this capture created are ever taken off, and each is checked
 * to be one Family Board made before it goes (CLAUDE.md).
 */

/** How long Alexa's capture waits for Claude before handing off. Simple requests take 2 to 3.5 s. */
export const HAND_OFF_AFTER_MS = 3500;
/** The latest the quick check may answer, from the start of the capture. */
export const QUICK_CHECK_BY_MS = 4200;
/**
 * ChatGPT (#183) gives an Action 45 seconds. Its capture waits this long for
 * Claude before handing off, and the whole reply fits in CHAT_BUDGET_MS,
 * leaving a few seconds for a cold start and the network.
 */
export const CHAT_HAND_OFF_AFTER_MS = 28_000;
export const CHAT_BUDGET_MS = 38_000;
/** A handed-off ChatGPT capture's budget in the background: Claude starts again, with room for a long answer. */
export const CHAT_BACKGROUND_BUDGET_MS = 90_000;
/** At most this many things are named in the question. */
const QUESTION_ITEMS = 3;
const WHAT_MAX = 60;

export const SAY = {
  neutral: "Just working that out. Shall I read it back?",
  stillGoing: "It's still going. It'll be on the board in a moment.",
  couldNot: "Sorry, I couldn't work that out, so your words are in needs sorting on the board.",
  leftOff: "OK, I've left all of that off.",
  /**
   * Said if nobody answers the question, or Alexa can't place the answer.
   * Without one, Alexa says "There was a problem with the requested skill's
   * response" instead (seen 26 Nov).
   */
  reprompt: "Say yes to hear what I added, or no to leave it off.",
} as const;

export interface CaptureLaterDeps {
  store: LaterStore;
  queue: CaptureQueue;
  tasks: TaskStore;
  calendar: CalendarStore;
  /** The same capture as Alexa's, run with a longer budget and no hand-off. */
  capture: (input: CaptureInput, options: CaptureOptions) => Promise<CaptureOutcome>;
  /** The background capture's whole budget (VOICE_BUDGET_MS, as Siri's). */
  budgetMs: number;
  /** A ChatGPT capture's background budget (#183); `budgetMs` without it. */
  chatBudgetMs?: number;
  timeZone: string;
  activity?: ActivityRecorder;
  now?: () => Date;
  log?: Logger;
  /** How often `waitFor` looks. */
  pollMs?: number;
}

/** What "yes" found. */
export type LaterAnswer =
  | { kind: "done"; summary: string }
  | { kind: "failed" }
  | { kind: "still-going" }
  | { kind: "gone" };

export class CaptureLater {
  private readonly now: () => Date;
  private readonly log: Logger;

  constructor(private readonly deps: CaptureLaterDeps) {
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? defaultLog;
  }

  /** Records the capture and queues it. Returns its ID; throws if either step fails. */
  async start(job: Omit<LaterCaptureJob, "id">, signal: AbortSignal): Promise<string> {
    const id = randomUUID();
    const record: LaterRecord = {
      status: "waiting",
      createdAt: this.now().toISOString(),
      sortingTaskId: job.sortingTaskId,
      summary: null,
      items: [],
    };
    await abortable(this.deps.store.change(id, () => record), signal);
    await this.deps.queue.enqueue({ ...job, id }, { signal });
    return id;
  }

  /** Alexa's question, from what the quick check heard (null: it didn't answer in time). */
  question(heard: QuickHeard[] | null): string {
    if (!heard || heard.length === 0) return SAY.neutral;
    const today = localNow(this.now(), this.deps.timeZone).date;
    const phrases = heard.slice(0, QUESTION_ITEMS).map((h) => phrase(h, today));
    const more = heard.length - QUESTION_ITEMS;
    if (more > 0) phrases.push(more === 1 ? "one more thing" : `${more} more things`);
    return `I'll add ${joinList(phrases)}, OK?`;
  }

  /** The background job. Runs each capture at most once; a repeat delivery does nothing. */
  async run(job: LaterCaptureJob): Promise<LaterStatus | "skipped"> {
    const started = Date.now();
    let claimed = false;
    const found = await this.deps.store.change(job.id, (r) => {
      claimed = r?.status === "waiting";
      return claimed && r ? { ...r, status: "running" } : null;
    });
    if (!claimed) {
      if (found?.status === "cancelled") {
        // "No" came before the job started: only the Needs sorting task to take off.
        await this.takeOff(sortingItem(found.sortingTaskId), false);
        await this.deps.store.change(job.id, (r) => (r ? { ...r, status: "removed" } : null));
        this.log.info("capture_later.done", { status: "removed", ms: Date.now() - started });
        return "removed";
      }
      this.log.info("capture_later.skipped", { found: found?.status ?? null });
      return "skipped";
    }

    let outcome: CaptureOutcome | null = null;
    try {
      const chat = job.source === "chat";
      outcome = await this.deps.capture(
        { text: job.text, from: job.from, source: chat ? "chat" : "alexa", ...(chat && job.via ? { via: job.via } : {}) },
        { budgetMs: chat ? (this.deps.chatBudgetMs ?? this.deps.budgetMs) : this.deps.budgetMs, background: true },
      );
    } catch (err) {
      this.log.error("capture_later.capture_failed", { error: errorKind(err) });
    }
    const items = (outcome?.saved ?? []).map((s) => ({ kind: s.kind, id: s.id }));
    const ok = items.length > 0;
    // Saved: the words aren't needed in Needs sorting any more. Not saved: they stay there.
    if (ok) await this.takeOff(sortingItem(job.sortingTaskId), false);

    const final = await this.deps.store.change(job.id, (r) => {
      if (!r || r.status === "cancelled") return null;
      return { ...r, status: ok ? "done" : "failed", summary: ok ? (outcome?.summary ?? null) : null, items };
    });
    let status: LaterStatus = final?.status ?? (ok ? "done" : "failed");
    if (final?.status === "cancelled") {
      // "No" came while it ran: take off what it added (and the words, if they're still there).
      await this.takeOff(ok ? items : sortingItem(job.sortingTaskId), ok);
      await this.deps.store.change(job.id, (r) => (r ? { ...r, status: "removed", items } : null));
      status = "removed";
    }
    this.log.info("capture_later.done", { status, source: job.source ?? "alexa", saved: items.length, ms: Date.now() - started });
    return status;
  }

  /** For "yes": waits until `until` (Date.now() ms) for the job to finish. */
  async waitFor(id: string, until: number): Promise<LaterAnswer> {
    const pollMs = this.deps.pollMs ?? 300;
    for (;;) {
      let record: LaterRecord | null = null;
      try {
        // A slow read mustn't hold Alexa past its time.
        record = await Promise.race([
          this.deps.store.get(id),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.max(0, until - Date.now()))),
        ]);
      } catch (err) {
        this.log.warn("capture_later.read_failed", { error: errorKind(err) });
      }
      if (record?.status === "done") return { kind: "done", summary: record.summary ?? "" };
      if (record?.status === "failed") return { kind: "failed" };
      if (record?.status === "cancelled" || record?.status === "removed") return { kind: "gone" };
      if (Date.now() + pollMs >= until) return { kind: "still-going" };
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  /** For "no": takes off everything this capture added, now or (if it's still running) when it finishes. */
  async cancel(id: string): Promise<void> {
    let toTakeOff: LaterRecord["items"] = [];
    let added = false;
    const record = await this.deps.store.change(id, (r) => {
      toTakeOff = [];
      if (!r) return null;
      if (r.status === "waiting" || r.status === "running") return { ...r, status: "cancelled" };
      if (r.status === "done" || r.status === "failed") {
        added = r.status === "done";
        toTakeOff = added ? r.items : sortingItem(r.sortingTaskId);
        return { ...r, status: "removed" };
      }
      return null;
    });
    await this.takeOff(toTakeOff, added);
    this.log.info("capture_later.cancelled", { found: record?.status ?? null, takenOff: toTakeOff.length });
  }

  /**
   * Takes items off, checking each is one Family Board made. `dismissed`:
   * a person said no, so it's recorded for the Inbox; the Needs sorting
   * stand-in isn't.
   */
  private async takeOff(items: LaterRecord["items"], dismissed: boolean): Promise<void> {
    const source = { type: "alexa" as const, label: "Said no to Alexa" };
    const entries: ActivityEntry[] = [];
    await Promise.all(
      items.map(async (item) => {
        try {
          if (item.kind === "task") {
            const task = await this.deps.tasks.get(item.id);
            if (!task) return;
            if (!task.createdByService) {
              this.log.warn("capture_later.not_ours", { kind: "task" });
              return;
            }
            await this.deps.tasks.deleteTask(item.id);
            if (dismissed) entries.push(taskEntry("dismissed", task, source));
          } else {
            const event = await this.deps.calendar.get(item.id);
            if (!event) return;
            // remove() refuses an event a person made.
            await this.deps.calendar.remove(item.id);
            if (dismissed) entries.push(eventEntry("dismissed", event, source));
          }
        } catch (err) {
          this.log.error("capture_later.take_off_failed", { kind: item.kind, error: errorKind(err) });
        }
      }),
    );
    if (entries.length > 0 && this.deps.activity) await this.deps.activity.record(entries, { timeoutMs: 2000 });
  }
}

function sortingItem(id: string | null): LaterRecord["items"] {
  return id ? [{ kind: "task", id }] : [];
}

/** "swimming on Saturday to the calendar", "milk to Shopping", "book the vet to your tasks". */
function phrase(h: QuickHeard, today: IsoDate): string {
  const what = speakable(h.what);
  if (h.kind === "shopping") return `${what} to Shopping`;
  if (h.kind === "event" && h.date && h.lastDate && h.lastDate > h.date) return `${what} ${spokenDays(h.date, h.lastDate, today)} to the calendar`;
  const day = h.date ? spokenDate(h.date, today) : null;
  const when = day ? (day === "today" || day === "tomorrow" ? ` ${day}` : ` on ${day}`) : "";
  return h.kind === "event" ? `${what}${when} to the calendar` : `${what}${when} to your tasks`;
}

/** Plain words only, and short: it's spoken. */
function speakable(text: string): string {
  const plain = text.replace(/[\u0000-\u001f<>{}[\]\\]/g, " ").replace(/\s+/g, " ").trim();
  return plain.length <= WHAT_MAX ? plain : `${plain.slice(0, WHAT_MAX).trimEnd()}`;
}

/** "a", "a, and b", "a, b, and c", as the readback does. */
function joinList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}
