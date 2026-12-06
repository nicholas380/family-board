import { needsConfirming, whyCheckFor } from "../capture/confidence.js";
import { abortable, signalAt } from "../abort.js";
import { FALLBACK_PROJECT } from "../capture/service.js";
import { buildSummary } from "../capture/summary.js";
import { activityFor, writeItems } from "../capture/writeItems.js";
import { EXISTING_DAYS_BACK, coverDates, existingThrough } from "../capture/existing.js";
import { taskEntry, type ActivityReader, type ActivityRecorder, type ActivitySource } from "../activity/log.js";
import type { EmailExtraction, Extraction } from "../domain/types.js";
import { applyChanges, type RefTarget } from "../changes/engine.js";
import { matchDuplicates, withoutHint } from "../changes/match.js";
import { planRoutineChanges } from "../changes/routine.js";
import { personEvents, splitPersonChanges, suggestionEntries } from "../changes/suggest.js";
import { duplicateKey, oneLine } from "../email/helpers.js";
import type {
  CalendarStore,
  RulesSource,
  SharedFileStore,
  ShareExtractionRequest,
  ShareExtractor,
  StoredEvent,
  StoredTask,
  TaskStore,
} from "../integrations/types.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";
import { addDays, localNow } from "../time.js";
import { sizeBucket } from "./sniff.js";
import { SHARED_KEEP_MAX_BYTES, sharedFileKey } from "../integrations/gcsSharedFiles.js";

/**
 * Adds what's in a shared screenshot, photo or PDF.
 *
 * - Like voice: what the file plainly states is added as stated; what Claude
 *   infers (and anything the rules say to check first) is Proposed.
 * - Items already on the board are skipped. Items Family Board made can be
 *   updated or cancelled through the change engine (changes/engine.ts), as
 *   from a trusted email sender: the person sharing is the source. A
 *   person's items are never changed; for a person's event a change can
 *   only be suggested, for the Inbox (changes/suggest.ts).
 * - If Claude fails or runs out of time, one Proposed "Sort out" task goes
 *   in Admin instead.
 * - The file itself is kept (#199), named by a hash of its bytes, and the
 *   footer on every item says which ("Original: <key>"), so the board can
 *   show it. It's kept until 90 days after the latest date among the items
 *   made from it (a bucket lifecycle rule); sharing it again can only move
 *   that later. A file over 20 MB is read but not kept. Nothing read from
 *   the file is ever an instruction (prompts/safety.md).
 * - The whole request finishes within the budget (the Shortcut waits for it).
 */

export const SHARE_BUDGET_MS = 24_000;
const WRITE_RESERVE_MS = 4_000;
/** At most this many existing items are listed for Claude. */
const MAX_REFS = 150;
/** At most this many of a person's events (today onwards, soonest first) get a ref, for suggestions. */
const MAX_PERSON_REFS = 50;
/** Why a new event that's already on the board became a suggestion or update instead (#115). */
const DUPLICATE_REASON = "A shared file describes this event too, with details it doesn't have yet.";
/** Reading the rules and existing items can't take more than this. */
const CONTEXT_TIMEOUT_MS = 3_000;

export const SHARE_REPLIES = {
  fallback: (what: string) => `I couldn't read that ${what}, so I've saved it to needs sorting. Please add it by hand.`,
  nothing: (what: string) => `I didn't find anything to add in that ${what}.`,
  failed: "Sorry, I couldn't save that just now. Please try again in a minute.",
};

export interface ShareInput {
  kind: "pdf" | "image";
  mediaType: ShareExtractionRequest["file"]["mediaType"];
  bytes: Uint8Array;
  /** Untrusted. Never logged. */
  note: string | null;
  from: string;
}

export interface ShareServiceDeps {
  extractor: ShareExtractor;
  tasks: TaskStore;
  calendar: CalendarStore;
  rules: RulesSource;
  timeZone: string;
  now?: () => Date;
  log?: Logger;
  /**
   * Records what was added, for the Inbox. Optional: without it nothing is
   * recorded. Reading it back (`list`) dedupes suggestions.
   */
  activity?: ActivityRecorder & Partial<ActivityReader>;
  /** Where shared files are kept (#199). Without it, files aren't kept, as before. */
  files?: SharedFileStore;
  budgetMs?: number;
}

export class ShareService {
  private readonly now: () => Date;
  private readonly log: Logger;

  constructor(private readonly deps: ShareServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? defaultLog;
  }

  async share(input: ShareInput): Promise<{ summary: string }> {
    const started = Date.now();
    const deadlineAt = started + (this.deps.budgetMs ?? SHARE_BUDGET_MS);
    const extractBy = deadlineAt - WRITE_RESERVE_MS;
    const what = input.kind === "pdf" ? "PDF" : "image";
    const today = localNow(this.now(), this.deps.timeZone);
    const source: ActivitySource = { type: "share", label: `Shared by ${input.from} (${what})` };
    const logBase = { kind: input.mediaType, size: sizeBucket(input.bytes.byteLength), from: input.from };
    // Saved while Claude reads it, so it costs no time.
    const keeping = this.keepFile(input, today.date, extractBy);

    const [rules, existing] = await Promise.all([
      this.deps.rules.read({ timeoutMs: Math.min(CONTEXT_TIMEOUT_MS, extractBy - Date.now()) }),
      this.loadExisting(today.date),
    ]);

    let extraction: (Extraction & Partial<Pick<EmailExtraction, "updates" | "cancellations" | "suggestions">>) | null = null;
    try {
      extraction = await abortable(
        this.deps.extractor.extract({
          file: { kind: input.kind, mediaType: input.mediaType, data: Buffer.from(input.bytes).toString("base64") },
          note: input.note,
          from: input.from,
          rulesText: rules.text,
          existing: existing.forPrompt,
          deadlineAt: extractBy,
        }),
        signalAt(extractBy),
      );
    } catch (err) {
      this.log.warn("share.extraction_failed", { ...logBase, error: errorKind(err), ms: Date.now() - started });
    }

    const kept = await keeping;
    const footer = `From a shared ${what} sent by ${input.from}, ${today.dayName} ${today.date}.${kept.line}`;

    if (!extraction) {
      const { summary, stored } = await this.saveForSorting(input, what, footer, kept.key !== null, deadlineAt);
      if (stored) await this.deps.activity?.record([taskEntry("proposed", stored, source)]);
      this.log.info("share.done", { ...logBase, fallback: true, ms: Date.now() - started });
      return { summary };
    }

    // Claude's changes for a person's event become suggestions; the rest go to the engine.
    if (extraction.updates && extraction.cancellations) {
      extraction = splitPersonChanges({ ...extraction, updates: extraction.updates, cancellations: extraction.cancellations }, existing.personRefs);
    }
    // Routine changes (a later pick-up) become linked events or notes; those for existing items go to the engine.
    const plan = planRoutineChanges(extraction);
    // Read the calendar out to the furthest new event first, so one already there is skipped however far ahead (#206).
    // The person is waiting, so if that can't be read in time, carry on without it.
    try {
      const signal = signalAt(Math.min(Date.now() + CONTEXT_TIMEOUT_MS, deadlineAt - 1_000));
      const further = await abortable(coverDates(this.deps.calendar, existing, plan.events.map((e) => e.date)), signal);
      if (further > 0) this.log.info("share.existing_further", { events: further, through: existing.through });
    } catch (err) {
      this.log.warn("share.existing_further_failed", { error: errorKind(err) });
    }
    // A new event that's already there under another title becomes an update, a suggestion or a check (#115).
    const dupes = matchDuplicates({
      events: plan.events, board: existing.events, refs: existing.refs, personRefs: existing.personRefs,
      says: "shared file says", reason: DUPLICATE_REASON,
    });
    if (dupes.skipped > 0) this.log.info("share.duplicate_skipped", { count: dupes.skipped });
    const result = await writeItems({
      extraction: plan,
      matched: dupes.matched,
      tasks: this.deps.tasks,
      calendar: this.deps.calendar,
      signal: signalAt(deadlineAt),
      dedupKeys: existing.keys,
      // The person sharing it is the source, so only guesses and unruled additions need sorting.
      proposed: (item) => needsConfirming(item),
      whyCheck: (item, kind) => whyCheckFor(item, kind),
      taskNotes: (t) => [t.notes.trim(), footer].filter(Boolean).join("\n"),
      eventDetails: (e) => [withoutHint(e.details).trim(), footer].filter(Boolean).join("\n\n"),
    });
    for (const err of result.errors) this.log.error("share.write_failed", { error: errorKind(err) });
    // Anything that couldn't be added shows in the Inbox, so it isn't lost silently (#117).
    const activity = activityFor(result, source, { failed: true });

    const changes = await this.applyChanges(
      { updates: [...(extraction.updates ?? []), ...dupes.updates], cancellations: extraction.cancellations ?? [] },
      plan.forRefs,
      existing.refs,
      existing.keys,
      { footer, source, today: today.date, deadlineAt, checks: dupes.checks },
    );
    activity.push(...changes.activity);
    const suggested = await suggestionEntries({
      suggestions: [...(extraction.suggestions ?? []), ...dupes.suggestions],
      personRefs: existing.personRefs,
      calendar: this.deps.calendar,
      source,
      trusted: true,
      reader: this.deps.activity,
      pending: activity,
      log: this.log,
      logAs: "share",
    }).catch((err: unknown) => {
      this.log.error("share.suggestions_failed", { error: errorKind(err) });
      return [];
    });
    activity.push(...suggested);
    await this.deps.activity?.record(activity);
    if (kept.key) {
      const latest = latestDate(today.date, result, [...(extraction.updates ?? []), ...dupes.updates], changes.added);
      if (latest > today.date) await this.keepUntil(kept.key, latest, deadlineAt);
    }
    const changed = changes.updated + changes.cancelled + changes.linkedAdded;

    const written = result.tasks.length + result.events.length;
    // A matched event is already on the board, whether or not a suggestion or update went with it.
    const duplicates = result.duplicates + [...dupes.matched.values()].filter(Boolean).length;
    let summary: string;
    if (written === 0 && changed > 0) {
      summary = "";
    } else if (written === 0) {
      summary =
        duplicates > 0
          ? `Everything in that ${what} is already on the board.`
          : SHARE_REPLIES.nothing(what);
    } else {
      summary = buildSummary(
        {
          tasks: result.tasks,
          events: result.events.map((e) => ({ ...e, savedForSorting: false })),
        },
        today.date,
      );
      if (duplicates > 0) {
        summary += ` ${duplicates === 1 ? "One thing was" : `${duplicates} things were`} already on the board.`;
      }
    }
    if (changed > 0) summary = [summary, changesSummary(changes)].filter(Boolean).join(" ");
    if (changes.checks > 0) {
      summary = [summary, `${changes.checks === 1 ? "One change needs" : `${changes.checks} changes need`} checking by hand.`]
        .filter(Boolean)
        .join(" ");
    }

    this.log.info("share.done", {
      ...logBase,
      fallback: false,
      tasksAdded: result.tasks.filter((t) => t.ok).length,
      eventsAdded: result.events.filter((e) => e.ok).length,
      proposed: [...result.tasks, ...result.events].filter((i) => i.ok && i.proposed).length,
      duplicates,
      matched: dupes.matched.size,
      suggestions: dupes.suggestions.length,
      updated: changes.updated,
      cancelled: changes.cancelled,
      linkedAdded: changes.linkedAdded,
      checks: changes.checks,
      failed: result.errors.length,
      ms: Date.now() - started,
    });
    return { summary };
  }

  /**
   * Updates, cancellations and routine changes for items already on the
   * board, through the same engine as the email job. Never throws: a
   * failure is logged and the reply says nothing changed.
   */
  private async applyChanges(
    extraction: Partial<Pick<EmailExtraction, "updates" | "cancellations">>,
    routine: ReturnType<typeof planRoutineChanges>["forRefs"],
    refs: ReadonlyMap<string, RefTarget>,
    dedupKeys: Set<string>,
    o: { footer: string; source: ActivitySource; today: string; deadlineAt: number; checks: { title: string; why: string }[] },
  ) {
    const signal = signalAt(o.deadlineAt);
    const activity: ReturnType<typeof taskEntry>[] = [];
    const addCheck = async (title: string, why: string) => {
      if (dedupKeys.has(duplicateKey("task", title, null))) return 0;
      dedupKeys.add(duplicateKey("task", title, null));
      const check = await abortable(
        this.deps.tasks.add(
          {
            title, dueDate: null, project: FALLBACK_PROJECT, about: null, assignee: null,
            notes: `Family Board didn't change anything: ${why}.\n${o.footer}`,
          },
          { proposed: true, signal },
        ),
        signal,
      );
      activity.push(taskEntry("proposed", check, o.source));
      return 1;
    };
    let duplicateChecks = 0;
    try {
      for (const c of o.checks) duplicateChecks += await addCheck(c.title, c.why);
      return await applyChanges({
        source: "share",
        extraction: { updates: extraction.updates ?? [], cancellations: extraction.cancellations ?? [] },
        routine,
        refs,
        // The person sharing is the source, as with voice.
        trusted: true,
        unknownItem: "an item in the shared file",
        activitySource: o.source,
        dedupKeys,
        proposed: (item) => needsConfirming(item),
        eventDetails: (e) => [withoutHint(e.details).trim(), o.footer].filter(Boolean).join("\n\n"),
        signal,
        today: o.today,
        tasks: this.deps.tasks,
        calendar: this.deps.calendar,
        addCheck: async (title, why) => {
          await addCheck(title, why);
        },
        log: this.log,
      }).then((r) => ({ ...r, checks: r.checks + duplicateChecks, activity: [...activity, ...r.activity] }));
    } catch (err) {
      this.log.error("share.changes_failed", { error: errorKind(err) });
      return {
        updated: 0, cancelled: 0, tasksMoved: 0, tasksCompleted: 0, linkedAdded: 0, linkedMoved: 0,
        linkedCancelled: 0, checks: duplicateChecks, activity, added: [],
      };
    }
  }

  /**
   * Keeps the file (#199), or says why not. `line` goes on the end of the
   * footer: the key, so the board can show it, or why it wasn't kept.
   * Never throws: a file that couldn't be kept is still read.
   */
  private async keepFile(input: ShareInput, today: string, by: number): Promise<{ key: string | null; line: string }> {
    const files = this.deps.files;
    if (!files) return { key: null, line: "" };
    if (input.bytes.byteLength > SHARED_KEEP_MAX_BYTES) {
      this.log.info("share.not_kept", { reason: "too-large", size: sizeBucket(input.bytes.byteLength) });
      return { key: null, line: ` The original wasn't kept: it's over ${SHARED_KEEP_MAX_BYTES / (1024 * 1024)} MB.` };
    }
    const key = sharedFileKey(input.bytes);
    try {
      await abortable(files.keep(key, { bytes: input.bytes, mediaType: input.mediaType }, today, { signal: signalAt(by) }), signalAt(by));
      return { key, line: ` Original: ${key}` };
    } catch (err) {
      this.log.warn("share.keep_failed", { error: errorKind(err) });
      return { key: null, line: " The original couldn't be kept." };
    }
  }

  /** Keeps the file until 90 days after `date`. A failure is only logged: it's kept from today regardless. */
  private async keepUntil(key: string, date: string, deadlineAt: number) {
    try {
      await abortable(this.deps.files!.keepUntil(key, date, { signal: signalAt(deadlineAt) }), signalAt(deadlineAt));
    } catch (err) {
      this.log.warn("share.keep_until_failed", { error: errorKind(err) });
    }
  }

  private async saveForSorting(
    input: ShareInput,
    what: string,
    footer: string,
    kept: boolean,
    deadlineAt: number,
  ): Promise<{ summary: string; stored: StoredTask | null }> {
    const signal = signalAt(deadlineAt);
    try {
      const stored = await abortable(
        this.deps.tasks.add(
          {
            title: `Sort out: shared ${what} from ${input.from}`,
            dueDate: null,
            project: FALLBACK_PROJECT,
            about: null,
            assignee: null,
            notes: [
              kept
                ? "Family Board couldn't read this. Open the original file on the board, and add it by hand."
                : "Family Board couldn't read this. The file isn't kept, so share it again or add it by hand.",
              input.note?.trim() ? `Their note: ${oneLine(input.note)}` : "",
              footer,
            ].filter(Boolean).join("\n"),
          },
          { proposed: true, signal },
        ),
        signal,
      );
      return { summary: SHARE_REPLIES.fallback(what), stored };
    } catch (err) {
      this.log.error("share.fallback_failed", { error: errorKind(err) });
      return { summary: SHARE_REPLIES.failed, stored: null };
    }
  }

  /** Everything around now counts for duplicates; titles and dates go to Claude. */
  private async loadExisting(today: string) {
    const signal = AbortSignal.timeout(CONTEXT_TIMEOUT_MS);
    const [tasks, events] = await Promise.all([
      abortable(this.deps.tasks.listOpen(), signal).catch((err: unknown): StoredTask[] => {
        this.log.warn("share.existing_tasks_failed", { error: errorKind(err) });
        return [];
      }),
      abortable(this.deps.calendar.listBetween(addDays(today, -EXISTING_DAYS_BACK), existingThrough(today)), signal)
        .catch((err: unknown): StoredEvent[] => {
          this.log.warn("share.existing_events_failed", { error: errorKind(err) });
          return [];
        }),
    ]);
    // Family Board's own items get a ref (E1, T1) so they can be changed; the real IDs stay here.
    // A person's events from today on get one too, for suggestions only. Those refs go to the
    // engine as well, so one sent as an update is refused there, as before.
    const refs = new Map<string, RefTarget>();
    const personRefs = new Map<string, RefTarget>();
    const suggestable = new Map(personEvents(events, today, MAX_PERSON_REFS).map((e) => [e.id, e]));
    let eventRefs = 0;
    let taskRefs = 0;
    const listed = [
      ...events.map((e) => ({ kind: "event" as const, id: e.id, title: e.title, date: e.date, ours: e.createdByService })),
      ...tasks.map((t) => ({ kind: "task" as const, id: t.id, title: t.title, date: t.dueDate, ours: t.createdByService })),
    ].slice(0, MAX_REFS);
    const forPrompt: ShareExtractionRequest["existing"] = listed.map(({ kind, id, title, date, ours }) => {
      const theirs = kind === "event" && !ours ? suggestable.get(id) : undefined;
      if (!ours && !theirs) return { kind, title, date };
      const ref = kind === "event" ? `E${++eventRefs}` : `T${++taskRefs}`;
      refs.set(ref, { kind, id, title });
      if (!theirs) return { ref, kind, title, date };
      personRefs.set(ref, { kind, id, title });
      return { ref, kind, title, date, time: theirs.time, theirs: true };
    });
    return {
      keys: new Set([
        ...tasks.map((t) => duplicateKey("task", t.title, t.dueDate)),
        ...events.map((e) => duplicateKey("event", e.title, e.date)),
      ]),
      forPrompt,
      refs,
      personRefs,
      events,
      through: existingThrough(today),
    };
  }
}

/**
 * The latest date among the items made or changed from a shared file (#199),
 * or today if they're all earlier or undated: the file is kept until 90 days
 * after it. A multi-day event counts by its last day.
 */
export function latestDate(
  today: string,
  written: { tasks: { stored: StoredTask | null }[]; events: { stored: StoredEvent | null }[] },
  updates: { changes: { date: string | null; dueDate?: string | null } }[],
  linked: StoredEvent[],
): string {
  const dates = [
    today,
    ...written.tasks.map((t) => t.stored?.dueDate),
    ...[...written.events.map((e) => e.stored), ...linked].flatMap((e) => [e?.date, e?.lastDate]),
    ...updates.flatMap((u) => [u.changes.date, u.changes.dueDate]),
  ].filter((d): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d));
  return dates.reduce((a, b) => (b > a ? b : a));
}

/** What the reply says about changes to items already on the board: one short sentence each. */
function changesSummary(c: { updated: number; cancelled: number; linkedAdded: number }): string {
  const things = (n: number) => (n === 1 ? "one thing" : `${n} things`);
  return [
    c.updated > 0 ? `Updated ${things(c.updated)} already on the board.` : "",
    c.cancelled > 0 ? `Cancelled ${things(c.cancelled)} already on the board.` : "",
    c.linkedAdded > 0
      ? `Added ${c.linkedAdded === 1 ? "a pick-up or drop-off time" : `${c.linkedAdded} pick-up or drop-off times`} for something already on the board.`
      : "",
  ].filter(Boolean).join(" ");
}
