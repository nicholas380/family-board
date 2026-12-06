import { eventEntry, taskEntry, type ActivityEntry, type ActivityRecorder, type ActivitySource } from "../activity/log.js";
import { needsConfirming, whyCheckFor, withAssumption, withCheckReason, withCheckReasonText } from "./confidence.js";
import { CHAT_APPS, type CaptureExtraction, type ChatApp, type ExtractedEvent, type ExtractedTask, type Extraction, type ProposedTask, type QuickHeard, type Source } from "../domain/types.js";
import { boardCandidates, type Candidate } from "../changes/refs.js";
import {
  ExtractionError,
  PROJECTS,
  type CalendarStore,
  type Extractor,
  type LaterCaptureJob,
  type QuickCheck,
  type StoredEvent,
  type StoredTask,
  type TaskStore,
} from "../integrations/types.js";
import { abortable, signalAt } from "../abort.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";
import { localNow } from "../time.js";
import { buildSummary, type CaptureResult } from "./summary.js";
import { heardTooLittle, plainShoppingItem, tooLittleReply } from "./fromWords.js";

/**
 * Turns what someone said into tasks and events.
 *
 * - What the person asked for is added as asked, and so is a prep task that
 *   follows a lead time in the rules Doc. Anything with a guess in it, or
 *   that Claude added on its own judgement, gets the "Proposed" label for a
 *   person to confirm (see `needsConfirming`).
 * - Shopping items go to Shopping with no due date.
 * - If nothing in the words says what to add ("add", "please add"), nothing
 *   is saved and the reply asks for it again (`heardTooLittle`).
 * - If Claude can't help (timeout, error, nothing usable), a plain request for
 *   the Shopping list is added to Shopping anyway (`plainShoppingItem`).
 *   Anything else is saved as one Proposed task in Admin, so nothing said is
 *   ever lost.
 * - This only ever creates. It never updates or deletes anything.
 * - From the wall board (#80), Claude is also shown the items the words may
 *   be changing (changes/refs.ts), and may say the words change one. That
 *   change is checked here in code (see `heardChange`) and handed back as
 *   `heardChange` for the board to preview; nothing is written for it here.
 *   Adds in the same words are saved as usual.
 *
 * On Alexa, a capture Claude hasn't finished within HAND_OFF_AFTER_MS is
 * handed off to finish in the background, and Alexa asks "I'll add …, OK?"
 * meanwhile (#143, see capture/later.ts). The words are saved to Needs
 * sorting first, so they're kept even if the background job never runs.
 * A ChatGPT brain dump (#183) that Claude hasn't finished within
 * CHAT_HAND_OFF_AFTER_MS is handed off the same way, with no question: the
 * reply says it's still being sorted, and the Inbox shows the rest.
 *
 * The whole capture fits in a time budget, because Alexa gives up after 8
 * seconds. Siri waits much longer, so it can have its own, bigger budget
 * (VOICE_BUDGET_MS), which turns a slow cold start into a slower reply rather
 * than a "Sort out" task. The clock starts before the rules Doc is read. Extraction must
 * finish WRITE_RESERVE_MS before the end, leaving time to save the results
 * (or the words, if extraction failed). Writes still running at the end of
 * the budget are abandoned and reported as not saved.
 */

export const CAPTURE_BUDGET_MS = 6500;
/** The most the board's candidate list may take to read, before Claude is called. */
export const CANDIDATES_MS = 3000;
export const WRITE_RESERVE_MS = 1500;
/**
 * The most the activity log write may add to a capture. It also has to end
 * by the capture's deadline, so Alexa's reply is never held up past its
 * budget; if it can't, the records are dropped with a WARNING.
 */
export const ACTIVITY_TIMEOUT_MS = 800;

export const FALLBACK_PROJECT = "Admin";
export const FALLBACK_REPLY = "I've saved that to needs sorting.";
/** Claude ran out of time (#143): says so, so nobody thinks it reached the calendar. */
export const TIMED_OUT_REPLY = "I ran out of time working that out, so I've saved your words to needs sorting.";
export const FAILURE_REPLY = "Sorry, I couldn't save that just now. Please try again in a minute.";
/** ChatGPT's reply when a long capture is finishing in the background (#183). */
export const CHAT_HANDED_OFF_REPLY =
  "That's a lot to sort, so I'm still working through it. Everything will be on the board in a minute or two, and the Inbox will show what I added.";
const FALLBACK_TITLE_MAX = 150;

export interface CaptureOutcome {
  summary: string;
  /** True when nothing was saved because too little was heard: the reply asks for it again. */
  heardTooLittle?: boolean;
  /** True when nothing at all could be saved (the summary says to try again), so a screen can keep the words. */
  nothingSaved?: boolean;
  /** Each item saved, and where it went, from the stored items (for the board's "Loo roll → Shopping" line). */
  saved?: SavedItem[];
  /**
   * From the wall board: a change the words asked for, checked in code but
   * not written (the board previews it and waits for Apply). Undefined when
   * the words didn't ask for one.
   */
  heardChange?: HeardChangeOutcome;
  /**
   * On Alexa or ChatGPT: Claude was slow, so the capture is finishing in the
   * background (#143, #183). On Alexa, `summary` is the question to ask.
   */
  handedOff?: { id: string };
}

/** How one call to `capture` runs. */
export interface CaptureOptions {
  /** Overrides the source's budget (the background job's longer one). */
  budgetMs?: number;
  /**
   * The background run of a handed-off Alexa capture (#143): never hands off
   * again, and saves nothing to Needs sorting if Claude can't help, because
   * the words are already there.
   */
  background?: boolean;
}

/** Hands a slow Alexa capture to the background (capture/later.ts). */
export interface HandOff {
  /** How long to wait for Claude first. */
  afterMs: number;
  /** The latest the quick check may answer, from the start of the capture. */
  quickCheckByMs: number;
  quickCheck: QuickCheck;
  /** Records and queues it; returns its ID. Throws if it can't. */
  start(job: Omit<LaterCaptureJob, "id">, signal: AbortSignal): Promise<string>;
  /** The question Alexa asks meanwhile. */
  question(heard: QuickHeard[] | null): string;
}

/** Hands a slow ChatGPT capture to the background (#183): no quick check and no question. */
export interface ChatHandOff {
  /** How long to wait for Claude first. */
  afterMs: number;
  /** Records and queues it; returns its ID. Throws if it can't. */
  start(job: Omit<LaterCaptureJob, "id">, signal: AbortSignal): Promise<string>;
}

/** The fields a heard change sets; null leaves a field as it is. */
export interface HeardFields {
  title: string | null;
  date: string | null;
  startTime: string | null;
  endTime: string | null;
  location: string | null;
  details: string | null;
}

/**
 * A change heard on the board, after the code's checks:
 * - refused: the words asked to delete or cancel something.
 * - one-at-a-time: more than one change; none is handled.
 * - nothing: the change set no field.
 * - not-found: no listed item fits.
 * - change: one change, and every listed item it could mean (the person picks if more than one).
 */
export type HeardChangeOutcome =
  | { kind: "refused" | "one-at-a-time" | "nothing" | "not-found" }
  | { kind: "change"; targets: Candidate[]; fields: HeardFields };

/**
 * Words that ask to get rid of something. The board never deletes or
 * cancels (CLAUDE.md), so a change heard with one of these is refused.
 */
export const DELETE_WORDS = /\b(delete|deleted|cancel|cancelled|canceled|remove|removed|scrap|scrapped|get rid of|call off|called off)\b/i;

/** One item a capture saved. `where` is the task's project or "calendar"; `check` means it's Proposed. */
export interface SavedItem {
  kind: "task" | "event";
  id: string;
  title: string;
  where: string;
  date: string | null;
  check: boolean;
}

const savedTask = (t: StoredTask): SavedItem => ({ kind: "task", id: t.id, title: t.title, where: t.project, date: t.dueDate, check: t.proposed });
const savedEvent = (e: StoredEvent): SavedItem => ({ kind: "event", id: e.id, title: e.title, where: "calendar", date: e.date, check: e.proposed });

export interface CaptureInput {
  /** Untrusted: what the person said. */
  text: string;
  from: string;
  source: Source;
  /** Source "chat" only: which assistant sent it (#190). Absent means ChatGPT. */
  via?: ChatApp;
}

export { CHAT_APPS, type ChatApp };

export interface CaptureServiceDeps {
  extractor: Extractor;
  tasks: TaskStore;
  calendar: CalendarStore;
  timeZone: string;
  now?: () => Date;
  log?: Logger;
  /** A bigger budget for sources that can wait longer than Alexa (e.g. { siri: 20000 }). */
  budgetMsBySource?: Partial<Record<Source, number>>;
  /** Records what was added, for the Inbox. Optional: without it nothing is recorded. */
  activity?: ActivityRecorder;
  /** Alexa only: hands a slow capture to the background (#143). Without it, a slow capture is saved to Needs sorting. */
  handOff?: HandOff;
  /** ChatGPT only: hands a slow capture to the background (#183). Without it, a slow capture is saved to Needs sorting. */
  chatHandOff?: ChatHandOff;
  /** Overrides for tests: one budget for every source. */
  budgetMs?: number;
  writeReserveMs?: number;
}

export class CaptureService {
  private readonly now: () => Date;
  private readonly log: Logger;

  constructor(private readonly deps: CaptureServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? defaultLog;
  }

  async capture(input: CaptureInput, options: CaptureOptions = {}): Promise<CaptureOutcome> {
    const started = Date.now();
    if (heardTooLittle(input.text)) {
      this.log.info("capture.done", { from: input.from, source: input.source, reason: "heard-too-little", ms: 0 });
      return { summary: tooLittleReply(input.text), heardTooLittle: true };
    }
    const budgetMs = options.budgetMs ?? this.deps.budgetMs ?? this.deps.budgetMsBySource?.[input.source] ?? CAPTURE_BUDGET_MS;
    const deadlineAt = started + budgetMs;
    const extractBy = deadlineAt - (this.deps.writeReserveMs ?? WRITE_RESERVE_MS);
    // The board lists what a change may be about. Read before Claude, inside its share of the budget.
    const candidates =
      input.source === "board"
        ? await abortable(
            boardCandidates({
              tasks: this.deps.tasks,
              calendar: this.deps.calendar,
              today: localNow(this.now(), this.deps.timeZone).date,
              log: this.log,
            }),
            signalAt(Math.min(extractBy, Date.now() + CANDIDATES_MS)),
          ).catch((err: unknown) => {
            this.log.warn("capture.candidates_failed", { kind: "all", error: errorKind(err) });
            return { listed: [], byRef: new Map<string, Candidate>() };
          })
        : null;
    const handOff = input.source === "alexa" && !options.background ? this.deps.handOff : undefined;
    // Alongside Claude's full answer, a quick one to read back if the full one is slow (#143).
    const quick = handOff
      ? handOff.quickCheck.check({ text: input.text, deadlineAt: started + handOff.quickCheckByMs }).catch(() => null)
      : null;
    // The extractor keeps to the deadline itself; the race makes sure of it.
    const extracting = abortable(
      this.deps.extractor.extract({ ...input, deadlineAt: extractBy, ...(candidates ? { candidates: candidates.listed } : {}) }),
      signalAt(extractBy),
    ).then(
      (value) => ({ value }),
      (err: unknown) => ({ err }),
    );
    if (handOff && quick) {
      const first = await Promise.race([extracting, delay(started + handOff.afterMs - Date.now())]);
      if (first === null) {
        const asked = { quick, byMs: handOff.quickCheckByMs, question: (h: QuickHeard[] | null) => handOff.question(h) };
        return this.handOff(input, (job, signal) => handOff.start(job, signal), asked, started, deadlineAt);
      }
    }
    const chatHandOff = input.source === "chat" && !options.background ? this.deps.chatHandOff : undefined;
    if (chatHandOff) {
      const first = await Promise.race([extracting, delay(started + chatHandOff.afterMs - Date.now())]);
      if (first === null) return this.handOff(input, (job, signal) => chatHandOff.start(job, signal), null, started, deadlineAt);
    }
    let extraction: CaptureExtraction | null = null;
    const extracted = await extracting;
    const timedOut = "err" in extracted && isTimeout(extracted.err);
    if ("err" in extracted) {
      this.log.warn("capture.extraction_failed", { source: input.source, error: errorKind(extracted.err) });
    } else {
      extraction = extracted.value;
    }
    const extractMs = Date.now() - started;
    const heard = candidates ? heardChange(input.text, extraction, candidates.byRef) : undefined;
    const adds = (extraction?.tasks.length ?? 0) + (extraction?.events.length ?? 0);

    // Only a change (or a refused delete): nothing to add, so no rescue and no "Sort out" task.
    if (heard && adds === 0) {
      this.log.info("capture.done", {
        from: input.from,
        source: input.source,
        fallback: false,
        change: heard.outcome.kind,
        ...heard.counts,
        candidates: candidates?.listed.length ?? 0,
        extractMs,
        ms: Date.now() - started,
      });
      return { summary: "", saved: [], heardChange: heard.outcome };
    }

    let rescued = false;
    if (!extraction || (extraction.tasks.length === 0 && extraction.events.length === 0)) {
      const item = plainShoppingItem(input.text);
      if (item) {
        this.log.info("capture.shopping_rescue", { source: input.source, claudeAnswered: extraction !== null });
        extraction = { tasks: [item], events: [], summary: "", informationOnly: false };
        rescued = true;
      }
    }

    if (!extraction || (extraction.tasks.length === 0 && extraction.events.length === 0)) {
      if (options.background) {
        // The words are already in Needs sorting: nothing more to save.
        this.log.info("capture.done", {
          from: input.from,
          source: input.source,
          fallback: true,
          background: true,
          reason: extraction ? "nothing-usable" : "extraction-failed",
          extractMs,
          ms: Date.now() - started,
        });
        return { summary: "", nothingSaved: true, saved: [] };
      }
      const { summary, stored } = await this.saveForSorting(input, signalAt(deadlineAt), timedOut ? TIMED_OUT_REPLY : FALLBACK_REPLY);
      await this.recordActivity(stored ? [taskEntry("proposed", stored, activitySource(input))] : [], deadlineAt);
      this.log.info("capture.done", {
        from: input.from,
        source: input.source,
        fallback: true,
        reason: extraction ? "nothing-usable" : "extraction-failed",
        extractMs,
        ms: Date.now() - started,
      });
      return stored ? { summary, saved: [savedTask(stored)] } : { summary, nothingSaved: true, saved: [] };
    }

    const result = await this.write(extraction, input, signalAt(deadlineAt));
    await this.recordActivity(activityFor(result, activitySource(input)), deadlineAt);
    const today = localNow(this.now(), this.deps.timeZone).date;
    const summary = buildSummary(result, today);
    this.log.info("capture.done", {
      from: input.from,
      source: input.source,
      fallback: false,
      rescued,
      ...(options.background ? { background: true } : {}),
      tasksAdded: result.tasks.filter((t) => t.ok).length,
      eventsAdded: result.events.filter((e) => e.ok).length,
      proposed: [...result.tasks, ...result.events].filter((i) => i.ok && i.proposed).length,
      tasksFailed: result.tasks.filter((t) => !t.ok).length,
      eventsFailed: result.events.filter((e) => !e.ok).length,
      ...(heard ? { change: heard.outcome.kind, ...heard.counts } : {}),
      ...(candidates ? { candidates: candidates.listed.length } : {}),
      extractMs,
      ms: Date.now() - started,
    });
    const saved = [
      ...result.tasks.flatMap((t) => (t.stored ? [savedTask(t.stored)] : [])),
      ...result.events.flatMap((e) => (e.stored ? [savedEvent(e.stored)] : e.sortingTask ? [savedTask(e.sortingTask)] : [])),
    ];
    const withChange = heard ? { heardChange: heard.outcome } : {};
    return saved.length > 0 ? { summary, saved, ...withChange } : { summary, nothingSaved: true, saved, ...withChange };
  }

  /**
   * Claude is slow on Alexa (#143) or ChatGPT (#183): saves the words to
   * Needs sorting, hands the capture to the background, and returns the
   * reply: on Alexa (`asked`), the question built from the quick check. If
   * it can't be handed off, the words in Needs sorting are the result, as
   * before, with a reply that says so.
   */
  private async handOff(
    input: CaptureInput,
    start: HandOff["start"],
    asked: { quick: Promise<QuickHeard[] | null>; byMs: number; question: HandOff["question"] } | null,
    started: number,
    deadlineAt: number,
  ): Promise<CaptureOutcome> {
    const signal = signalAt(deadlineAt);
    const [heard, sorting] = await Promise.all([
      asked ? Promise.race([asked.quick, delay(started + asked.byMs - Date.now())]) : null,
      this.saveForSorting(input, signal, TIMED_OUT_REPLY),
    ]);
    await this.recordActivity(sorting.stored ? [taskEntry("proposed", sorting.stored, activitySource(input))] : [], deadlineAt);
    let id: string | null = null;
    try {
      const job = { text: input.text, from: input.from, sortingTaskId: sorting.stored?.id ?? null };
      id = await start(
        input.source === "chat" ? { ...job, source: "chat", ...(input.via && input.via !== "ChatGPT" ? { via: input.via } : {}) } : job,
        signal,
      );
    } catch (err) {
      this.log.error("capture.hand_off_failed", { error: errorKind(err) });
    }
    this.log.info("capture.done", {
      from: input.from,
      source: input.source,
      handedOff: id !== null,
      ...(asked ? { quickCheck: heard === null ? "none" : heard.length } : {}),
      savedForSorting: sorting.stored !== null,
      ms: Date.now() - started,
    });
    if (id) return { summary: asked ? asked.question(heard) : CHAT_HANDED_OFF_REPLY, handedOff: { id }, saved: [] };
    if (sorting.stored) return { summary: TIMED_OUT_REPLY, saved: [savedTask(sorting.stored)] };
    return { summary: FAILURE_REPLY, nothingSaved: true, saved: [] };
  }

  /** One write for the whole capture, inside what's left of its budget. Never throws. */
  private async recordActivity(entries: ActivityEntry[], deadlineAt: number): Promise<void> {
    if (!this.deps.activity || entries.length === 0) return;
    await this.deps.activity.record(entries, { timeoutMs: Math.min(ACTIVITY_TIMEOUT_MS, deadlineAt - Date.now()) });
  }

  private async write(extraction: Extraction, input: CaptureInput, signal: AbortSignal): Promise<WriteResult> {
    const tasks = extraction.tasks.map(normaliseTask);
    // Who sent it and how (#184), after what Claude wrote from their words, as on email and share items.
    const today = localNow(this.now(), this.deps.timeZone);
    const footer = `${sentBy(input)}, ${today.dayName} ${today.date}.`;
    const eventProposed = extraction.events.map((e) => needsConfirming(e));
    // A prep task is Proposed whenever its event is.
    const taskProposed = tasks.map((t) => needsConfirming(t) || (t.forEvent !== null && eventProposed[t.forEvent] === true));
    const eventWrites = extraction.events.map((e, i) =>
      abortable(
        this.deps.calendar.add(
          {
            ...e,
            details: withCheckReason(
              withAssumption([e.details, footer].filter(Boolean).join("\n\n"), e.assumed),
              eventProposed[i]! ? whyCheckFor(e, "event") : null,
            ),
          },
          { proposed: eventProposed[i]!, signal },
        ),
        signal,
      ),
    );
    // A prep task waits for its event so it can record the event's ID; other tasks don't wait.
    const taskWrites = tasks.map(async (t, i) => {
      const eventWrite = t.forEvent !== null ? eventWrites[t.forEvent] : undefined;
      const forEventId = eventWrite ? await eventWrite.then((e) => e.id, () => undefined) : undefined;
      // A Proposed item says why it needs a check (#85), as email and share items do.
      const why = taskProposed[i]! ? whyCheckFor(t, "task") : null;
      const task = { ...t, notes: withCheckReasonText(withAssumption([t.notes, footer].filter(Boolean).join("\n"), t.assumed), why) };
      return abortable(this.deps.tasks.add(task, { proposed: taskProposed[i]!, signal, forEventId }), signal);
    });
    const [taskResults, eventResults] = await Promise.all([
      Promise.allSettled(taskWrites),
      Promise.allSettled(eventWrites),
    ]);

    const value = <T>(r: PromiseSettledResult<T>) => (r.status === "fulfilled" ? r.value : null);
    const result: WriteResult = {
      tasks: tasks.map((item, i) => ({
        item,
        ok: taskResults[i]!.status === "fulfilled",
        proposed: taskProposed[i]!,
        stored: value(taskResults[i]!),
      })),
      events: extraction.events.map((item, i) => ({
        item,
        ok: eventResults[i]!.status === "fulfilled",
        proposed: eventProposed[i]!,
        savedForSorting: false,
        stored: value(eventResults[i]!),
        sortingTask: null,
      })),
    };
    for (const r of [...taskResults, ...eventResults]) {
      if (r.status === "rejected") this.log.error("capture.write_failed", { error: errorKind(r.reason) });
    }

    // An event the calendar wouldn't take is saved as a task, so it isn't lost.
    await Promise.all(
      result.events
        .filter((e) => !e.ok)
        .map(async (e) => {
          e.sortingTask = await this.trySaveEventAsTask(e.item, input, signal);
          e.savedForSorting = e.sortingTask !== null;
        }),
    );
    return result;
  }

  private async trySaveEventAsTask(
    event: ExtractedEvent,
    input: CaptureInput,
    signal: AbortSignal,
  ): Promise<StoredTask | null> {
    const when = event.startTime ? `${event.date} at ${event.startTime}` : event.date;
    try {
      return await this.addForSorting(
        {
          title: truncate(`Sort out: add "${event.title}" to the calendar (${when})`, 200),
          dueDate: null,
          project: FALLBACK_PROJECT,
          about: event.about,
          assignee: null,
          notes: [
            "The calendar couldn't be written to, so this event was saved here instead.",
            event.location ? `Location: ${event.location}` : "",
            event.details,
            `${sentBy(input)}.`,
          ].filter(Boolean).join("\n"),
        },
        signal,
      );
    } catch (err) {
      this.log.error("capture.event_fallback_failed", { error: errorKind(err) });
      return null;
    }
  }

  private addForSorting(task: ProposedTask, signal: AbortSignal) {
    return abortable(this.deps.tasks.add(task, { proposed: true, signal }), signal);
  }

  /** Saves the raw words as one Proposed task in Admin. */
  private async saveForSorting(
    input: CaptureInput,
    signal: AbortSignal,
    reply: string,
  ): Promise<{ summary: string; stored: StoredTask | null }> {
    try {
      const stored = await this.addForSorting(
        {
          title: `Sort out: ${truncate(input.text.trim(), FALLBACK_TITLE_MAX)}`,
          dueDate: null,
          project: FALLBACK_PROJECT,
          about: null,
          assignee: null,
          // Who said it goes last, so nothing in their words is read as who sent it (#184).
          notes: `${input.text.trim()}\n${sentBy(input)}.`,
        },
        signal,
      );
      return { summary: reply, stored };
    } catch (err) {
      this.log.error("capture.fallback_failed", { error: errorKind(err) });
      return { summary: FAILURE_REPLY, stored: null };
    }
  }
}

/** What `write` saved: the summary's view, plus the stored items for the activity log. */
interface WriteResult extends CaptureResult {
  tasks: (CaptureResult["tasks"][number] & { stored: StoredTask | null })[];
  events: (CaptureResult["events"][number] & { stored: StoredEvent | null; sortingTask: StoredTask | null })[];
}

/**
 * The line on every item a capture saves, saying who sent it and how (#184):
 * "Said by Sam to Siri", "Said to Alexa" (one speaker for the whole
 * house, so no name), "Sent by Alex from ChatGPT" (or Claude), "Added on the board
 * by Kitchen". The name is the phone token's owner (or the board screen's),
 * never from the words.
 * `itemSource` reads it back for the board.
 */
export function sentBy(input: Pick<CaptureInput, "from" | "source" | "via">): string {
  if (input.source === "siri") return `Said by ${input.from} to Siri`;
  if (input.source === "alexa") return "Said to Alexa";
  if (input.source === "chat") return `Sent by ${input.from} from ${input.via ?? "ChatGPT"}`;
  if (input.source === "board") return `Added on the board by ${input.from}`;
  return `Said by ${input.from}`;
}

/**
 * "Said by Sam", from Alexa or from Siri and the other voice routes ("Said
 * by Kitchen" from the board); "Sent by Alex from ChatGPT" (#183), or from Claude (#190).
 */
function activitySource(input: CaptureInput): ActivitySource {
  if (input.source === "chat") return { type: "chat", label: sentBy(input) };
  return { type: input.source === "alexa" ? "alexa" : "voice", label: `Said by ${input.from}` };
}

function activityFor(result: WriteResult, source: ActivitySource): ActivityEntry[] {
  const action = (proposed: boolean) => (proposed ? "proposed" : "added");
  return [
    ...result.events.flatMap((e) => {
      if (e.stored) return [eventEntry(action(e.proposed), e.stored, source)];
      // The calendar wouldn't take it, so it went in Admin as a Proposed task.
      if (e.sortingTask) return [taskEntry("proposed", e.sortingTask, source)];
      return [];
    }),
    ...result.tasks.flatMap((t) => (t.stored ? [taskEntry(action(t.proposed), t.stored, source)] : [])),
  ];
}

/** Shopping has no due date; an unknown project goes to Admin as Proposed. */
export function normaliseTask(task: ExtractedTask): ExtractedTask {
  const project = PROJECTS.find((p) => p.toLowerCase() === task.project.trim().toLowerCase());
  if (!project) return { ...task, project: FALLBACK_PROJECT, inferred: true, rule: null };
  if (project === "Shopping") return { ...task, project, dueDate: null };
  return { ...task, project };
}

/** Claude's own deadline, or the capture's race against it. */
function isTimeout(err: unknown): boolean {
  return (err instanceof ExtractionError && err.reason === "timeout") || (err instanceof Error && err.name === "TimeoutError");
}

/** Resolves to null after `ms` (at once if it's not positive). */
function delay(ms: number): Promise<null> {
  return new Promise((resolve) => setTimeout(() => resolve(null), Math.max(0, ms)));
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Checks a change Claude heard on the board, in code (#80). Claude's answer
 * is never taken on trust:
 * - Refs not on the list are dropped. A change with no field set is dropped.
 * - More than one change: none is handled, and the person is asked for one at a time.
 * - Asked to delete or cancel (Claude says so, or a change comes with words
 *   like "cancel"), or only delete words and nothing else heard: refused.
 * Returns undefined when the words asked for no change. Counts are for the log.
 */
export function heardChange(
  text: string,
  extraction: CaptureExtraction | null,
  byRef: ReadonlyMap<string, Candidate>,
): { outcome: HeardChangeOutcome; counts: { changesHeard: number; changesDropped: number; refsDropped: number } } | undefined {
  const raw = extraction?.changes ?? [];
  const adds = (extraction?.tasks.length ?? 0) + (extraction?.events.length ?? 0);
  const deleteWords = DELETE_WORDS.test(text);
  const counts = { changesHeard: raw.length, changesDropped: 0, refsDropped: 0 };
  if (extraction?.deleteAsked || (deleteWords && (raw.length > 0 || (extraction !== null && adds === 0)))) {
    return { outcome: { kind: "refused" }, counts };
  }
  if (raw.length === 0) return undefined;

  const kept: { targets: Candidate[]; fields: HeardFields }[] = [];
  for (const c of raw) {
    const fields: HeardFields = {
      title: c.title, date: c.date, startTime: c.startTime, endTime: c.endTime, location: c.location, details: c.details,
    };
    if (Object.values(fields).every((v) => v === null)) {
      counts.changesDropped++;
      continue;
    }
    const refs = [...new Set(c.refs.map((r) => r.trim()))];
    const targets = refs.flatMap((r) => {
      const t = byRef.get(r);
      return t ? [t] : [];
    });
    counts.refsDropped += refs.length - targets.length;
    kept.push({ targets, fields });
  }
  if (kept.length > 1) return { outcome: { kind: "one-at-a-time" }, counts };
  const only = kept[0];
  if (!only) return { outcome: { kind: "nothing" }, counts };
  if (only.targets.length === 0) return { outcome: { kind: "not-found" }, counts };
  return { outcome: { kind: "change", targets: only.targets, fields: only.fields }, counts };
}
