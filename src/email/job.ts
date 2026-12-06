import { abortable, signalAt } from "../abort.js";
import { FALLBACK_PROJECT } from "../capture/service.js";
import type { EmailExtraction } from "../domain/types.js";
import type {
  CalendarStore,
  EmailAttachmentForClaude,
  EmailExtractionRequest,
  EmailExtractor,
  EmailMessage,
  GmailReader,
  ProcessedState,
  ProcessedStore,
  RulesSource,
  StoredEvent,
  StoredTask,
  TaskStore,
} from "../integrations/types.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";
import { addDays, localNow } from "../time.js";
import { needsConfirming, whyCheckFor } from "../capture/confidence.js";
import { activityFor, writeItems } from "../capture/writeItems.js";
import { EXISTING_DAYS_BACK, coverDates, existingThrough, type KnownEvents } from "../capture/existing.js";
import { taskEntry, type ActivityEntry, type ActivityReader, type ActivityRecorder, type ActivitySource } from "../activity/log.js";
import { applyChanges, type RefTarget } from "../changes/engine.js";
import { matchDuplicates, withoutHint } from "../changes/match.js";
import { planRoutineChanges } from "../changes/routine.js";
import { withRefs } from "../changes/refs.js";
import { personEvents, splitPersonChanges, suggestionEntries } from "../changes/suggest.js";
import {
  GAVE_UP_NOTE,
  duplicateKey,
  emailSource,
  idHash,
  provenance,
  senderDomain,
  sortOutTitle,
  truncate,
} from "./helpers.js";
import { senderTrust } from "./trust.js";

/**
 * The hourly email job. Reads new mail in the configured Gmail labels and
 * turns each message into Proposed tasks and events, using the same rules
 * Doc and stores as voice capture.
 *
 * - What it adds goes straight on only when a trusted sender plainly stated
 *   it (see `needsConfirming`); everything else is Proposed. A trusted
 *   sender's update keeps a confirmed item confirmed unless its date moves.
 * - It can update or cancel only items the service created (see
 *   changes/engine.ts), never a person's, and never deletes anything. For a
 *   person's event it can only suggest a change, which goes in the activity
 *   log for the Inbox and touches nothing (see changes/suggest.ts).
 * - Prep tasks made with an event record the event's ID, so they move or
 *   complete with it.
 * - A message is marked processed only once its writes have finished, even
 *   if it produced nothing. If it fails, it's retried next run; after three
 *   failures it becomes one "Sort out" task in Admin and is marked done.
 * - Its only Gmail calls are list, get message and get attachment.
 */

export const MAX_FAILURES = 3;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Total per email, so the request to Claude stays well under its size limit. */
const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Images smaller than this are almost always logos and signature icons. */
const MIN_IMAGE_BYTES = 5 * 1024;
/** Time kept back at the end of the run for writes after the last extraction. */
const WRITE_RESERVE_MS = 20_000;
/** Why a new event that's already on the board became a suggestion or update instead (#115). */
const DUPLICATE_REASON = "An email describes this event too, with details it doesn't have yet.";
/** At most this many existing items are listed for Claude, each with a ref. */
const MAX_REFS = 150;
/** At most this many of a person's events (today onwards, soonest first) are listed too, for suggestions. */
const MAX_PERSON_REFS = 50;

export const DEFAULT_LIMITS = {
  /** Don't start another message after this long. */
  stopStartingAfterMs: 3 * 60_000,
  /** Everything stops by this long, inside Cloud Scheduler's 5-minute attempt deadline. */
  hardLimitMs: 4 * 60_000,
};

const ACCEPTED_TYPES: Record<string, EmailAttachmentForClaude["mediaType"]> = {
  "application/pdf": "application/pdf",
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/png": "image/png",
  "image/gif": "image/gif",
  "image/webp": "image/webp",
};

export interface EmailJobSummary {
  /** New messages found (not yet processed). */
  seen: number;
  /** Marked done this run, including information-only ones and "Sort out" give-ups. */
  processed: number;
  /** Left for the next run: over the per-run cap, or out of time. */
  skipped: number;
  /** Failed this run; retried next run unless they've now been given up on. */
  failed: number;
  tasksAdded: number;
  eventsAdded: number;
  duplicatesSkipped: number;
  /** Existing service-made items changed or cancelled. */
  updated: number;
  cancelled: number;
  /** "Check:" tasks added instead of changing something. */
  checks: number;
  /** Why the run stopped early, if it did. */
  stopped: null | "time" | "state-conflict";
}

export interface EmailJobDeps {
  gmail: GmailReader;
  state: ProcessedStore;
  extractor: EmailExtractor;
  tasks: TaskStore;
  calendar: CalendarStore;
  rules: RulesSource;
  /**
   * The settings Sheet's bundle (#237). With it, its Trusted senders tab
   * decides who's trusted (see `senderTrust`); without it, the rules Doc does.
   */
  settingsSheet?: RulesSource;
  timeZone: string;
  maxPerRun: number;
  log?: Logger;
  /** Wall-clock time, for dates. */
  now?: () => Date;
  /** Milliseconds, for timing the run. Tests replace it. */
  clock?: () => number;
  limits?: Partial<typeof DEFAULT_LIMITS>;
  /**
   * Records what each email added or changed, for the Inbox. Optional:
   * without it nothing is recorded. Reading it back (`list`) dedupes suggestions.
   */
  activity?: ActivityRecorder & Partial<ActivityReader>;
}

/**
 * What's already on the board. `keys` covers every item; `events` is every
 * event read, for matching a new one that's already there under another
 * title, and grows as a message's dates need it (see `coverDates`).
 */
interface Existing extends KnownEvents {
  /** Service-made items Claude may refer to. Real IDs stay here, in code. */
  ours: { kind: "task" | "event"; id: string; title: string; date: string | null }[];
  /** A person's events, listed for suggestions only. */
  theirs: { id: string; title: string; date: string; time: string | null }[];
}

interface Written {
  tasks: number;
  events: number;
  duplicates: number;
  updated: number;
  cancelled: number;
  checks: number;
}

type Outcome = ({ ok: true } & Written) | { ok: false; email: EmailMessage | null };

export class EmailJob {
  private readonly log: Logger;
  private readonly now: () => Date;
  private readonly clock: () => number;
  private readonly limits: typeof DEFAULT_LIMITS;

  constructor(private readonly deps: EmailJobDeps) {
    this.log = deps.log ?? defaultLog;
    this.now = deps.now ?? (() => new Date());
    this.clock = deps.clock ?? Date.now;
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
  }

  /** `lookbackDays` widens Gmail's search for a manually triggered run only; see routes/jobs.ts. */
  async run(options: { lookbackDays?: number } = {}): Promise<EmailJobSummary> {
    const started = this.clock();
    const hardAt = started + this.limits.hardLimitMs;
    const summary: EmailJobSummary = {
      seen: 0, processed: 0, skipped: 0, failed: 0,
      tasksAdded: 0, eventsAdded: 0, duplicatesSkipped: 0,
      updated: 0, cancelled: 0, checks: 0, stopped: null,
    };

    let { state, generation } = await this.deps.state.load();
    const candidates = await this.deps.gmail.listNew({
      exclude: new Set(Object.keys(state.processed)),
      ...(options.lookbackDays !== undefined ? { lookbackDays: options.lookbackDays } : {}),
    });
    summary.seen = candidates.length;
    const queue = candidates.slice(0, this.deps.maxPerRun);
    summary.skipped = candidates.length - queue.length;

    if (queue.length > 0) {
      const rules = await this.deps.rules.read();
      const { trusted } = await senderTrust(this.deps.settingsSheet, rules.text, this.log);
      const existing = await this.loadExisting();

      for (const [i, { id }] of queue.entries()) {
        if (this.clock() - started >= this.limits.stopStartingAfterMs) {
          summary.skipped += queue.length - i;
          summary.stopped = "time";
          break;
        }

        const msStart = this.clock();
        const outcome = await this.processOne(id, rules.text, trusted, existing, hardAt);
        const nowIso = this.now().toISOString();

        if (outcome.ok) {
          state = markProcessed(state, id, nowIso);
          summary.processed++;
          summary.tasksAdded += outcome.tasks;
          summary.eventsAdded += outcome.events;
          summary.duplicatesSkipped += outcome.duplicates;
          summary.updated += outcome.updated;
          summary.cancelled += outcome.cancelled;
          summary.checks += outcome.checks;
          this.log.info("email.processed", {
            msg: idHash(id), tasks: outcome.tasks, events: outcome.events,
            duplicates: outcome.duplicates, updated: outcome.updated, cancelled: outcome.cancelled,
            checks: outcome.checks, ms: this.clock() - msStart,
          });
        } else {
          summary.failed++;
          const count = (state.failures[id]?.count ?? 0) + 1;
          state = { ...state, failures: { ...state.failures, [id]: { count, lastAt: nowIso } } };
          this.log.warn("email.failed", { msg: idHash(id), attempt: count, ms: this.clock() - msStart });
          if (count >= MAX_FAILURES && (await this.giveUp(id, outcome.email, hardAt))) {
            state = markProcessed(state, id, nowIso);
            summary.processed++;
            summary.tasksAdded++;
          }
        }

        const next = await this.deps.state.save(state, generation);
        if (next === null) {
          // Another run saved first. Stop quietly; it, or the next run, carries on.
          summary.stopped = "state-conflict";
          summary.skipped += queue.length - i - 1;
          this.log.warn("email.state_conflict", {});
          break;
        }
        generation = next;
      }
    }

    this.log.info("email.run_done", { ...summary, ms: this.clock() - started });
    return summary;
  }

  /** Processes one email, then records what it added or changed in one activity log write. */
  private async processOne(
    id: string,
    rulesText: string,
    isTrusted: (address: string) => boolean,
    existing: Existing,
    hardAt: number,
  ): Promise<Outcome> {
    const activity: ActivityEntry[] = [];
    try {
      return await this.processOneInner(id, rulesText, isTrusted, existing, hardAt, activity);
    } finally {
      // Even if a later write failed: what was saved is on the board, and a retry skips it as a duplicate.
      await this.deps.activity?.record(activity);
    }
  }

  private async processOneInner(
    id: string,
    rulesText: string,
    isTrusted: (address: string) => boolean,
    existing: Existing,
    hardAt: number,
    activity: ActivityEntry[],
  ): Promise<Outcome> {
    let email: EmailMessage | null = null;
    try {
      email = await this.deps.gmail.getMessage(id);
      const source = emailSource(email.subject);
      const { attachments, unread } = await this.readAttachments(email);
      const trusted = isTrusted(email.fromAddress);
      if (!trusted) this.log.info("email.untrusted_sender", { msg: idHash(id), domain: senderDomain(email.fromAddress) });

      // Claude sees short refs (E1, T1); the real IDs stay in this map.
      // A change Claude sends for a person's ref becomes a suggestion (splitPersonChanges);
      // the engine still has every ref, so it refuses one anyway if it gets that far.
      const refs = new Map<string, RefTarget>();
      const personRefs = new Map<string, RefTarget>();
      const listed = withRefs([
        ...existing.ours.slice(-MAX_REFS).map((item) => ({ ...item, time: undefined, theirs: false })),
        ...existing.theirs.map((e) => ({ ...e, kind: "event" as const, theirs: true })),
      ]);
      const forPrompt: EmailExtractionRequest["existing"] = listed.map((item) => {
        const target = { kind: item.kind, id: item.id, title: item.title };
        refs.set(item.ref, target);
        if (item.theirs) personRefs.set(item.ref, target);
        return item.theirs
          ? { ref: item.ref, kind: item.kind, title: item.title, date: item.date, time: item.time, theirs: true }
          : { ref: item.ref, kind: item.kind, title: item.title, date: item.date };
      });

      const extraction = splitPersonChanges(await this.deps.extractor.extract({
        email,
        attachments,
        senderTrusted: trusted,
        rulesText,
        existing: forPrompt,
        deadlineAt: hardAt - WRITE_RESERVE_MS,
      }), personRefs);

      const footer = provenance(email, { trusted, unread, timeZone: this.deps.timeZone });
      // Routine changes (a later pick-up) become linked events or notes; those for existing items go to the engine.
      const plan = planRoutineChanges(extraction);
      // Read the calendar out to the furthest new event first, so one already there is skipped however far ahead (#206).
      // If that fails the email fails too, and is tried again next run, rather than risk adding copies.
      const further = await coverDates(this.deps.calendar, existing, plan.events.map((e) => e.date));
      if (further > 0) this.log.info("email.existing_further", { msg: idHash(id), events: further, through: existing.through });
      // A new event that's already there under another title becomes an update, a suggestion or a check (#115).
      const dupes = matchDuplicates({
        events: plan.events, board: existing.events, refs, personRefs, says: "email says", reason: DUPLICATE_REASON,
      });
      const added = await this.write({ ...extraction, ...plan }, footer, existing, signalAt(hardAt), trusted, source, activity, dupes.matched);
      if (!added) return { ok: false, email };
      if (dupes.matched.size > 0) {
        this.log.info("email.duplicates", {
          msg: idHash(id), matched: dupes.matched.size, updates: dupes.updates.length,
          suggestions: dupes.suggestions.length, checks: dupes.checks.length, skipped: dupes.skipped,
        });
      }
      if (dupes.skipped > 0) this.log.info("email.duplicate_skipped", { msg: idHash(id), count: dupes.skipped });

      const addCheck = async (title: string, why: string) => {
        if (existing.keys.has(duplicateKey("task", title, null))) return false;
        existing.keys.add(duplicateKey("task", title, null));
        const check = await this.deps.tasks.add(
          {
            title, dueDate: null, project: FALLBACK_PROJECT, about: null, assignee: null,
            notes: `Family Board didn't change anything: ${why}.\n${footer}`,
          },
          { proposed: true, signal: signalAt(hardAt) },
        );
        activity.push(taskEntry("proposed", check, source));
        return true;
      };
      let duplicateChecks = 0;
      for (const c of dupes.checks) if (await addCheck(c.title, c.why)) duplicateChecks++;

      const changes = await applyChanges({
        source: "email",
        extraction: { ...extraction, updates: [...extraction.updates, ...dupes.updates] },
        routine: plan.forRefs,
        refs,
        trusted,
        unknownItem: `an item from "${truncate(email.subject, 80)}"`,
        activitySource: source,
        dedupKeys: existing.keys,
        proposed: (item) => needsConfirming(item, { trustedSource: trusted }),
        eventDetails: (e) => [withoutHint(e.details).trim(), footer].filter(Boolean).join("\n\n"),
        signal: signalAt(hardAt),
        today: localNow(this.now(), this.deps.timeZone).date,
        tasks: this.deps.tasks,
        calendar: this.deps.calendar,
        addCheck: async (title, why) => {
          await addCheck(title, why);
        },
        log: this.log,
        msg: idHash(id),
      });
      activity.push(...changes.activity);
      activity.push(...(await suggestionEntries({
        suggestions: [...extraction.suggestions, ...dupes.suggestions],
        personRefs,
        calendar: this.deps.calendar,
        source,
        trusted,
        reader: this.deps.activity,
        pending: activity,
        log: this.log,
        logAs: "email",
      })));
      for (const e of changes.added) {
        existing.ours.push({ kind: "event", id: e.id, title: e.title, date: e.date });
        existing.events.push(e);
      }
      const written: Written = {
        ...added,
        // A matched event is already on the board, whether or not a suggestion or update went with it.
        duplicates: added.duplicates + [...dupes.matched.values()].filter(Boolean).length,
        updated: changes.updated,
        cancelled: changes.cancelled,
        checks: changes.checks + duplicateChecks,
        tasks: added.tasks + changes.checks + duplicateChecks,
        events: added.events + changes.linkedAdded,
      };

      // Nothing to add, but some attachments couldn't be read: don't let that pass silently.
      if (written.tasks + written.events + written.duplicates + written.updated + written.cancelled === 0 && unread.length > 0) {
        const sortOut = await abortable(
          this.deps.tasks.add(
            { title: sortOutTitle(email, id), dueDate: null, project: FALLBACK_PROJECT, about: null, assignee: null, notes: footer },
            { proposed: true, signal: signalAt(hardAt) },
          ),
          signalAt(hardAt),
        );
        activity.push(taskEntry("proposed", sortOut, source));
        written.tasks++;
      }
      return { ok: true, ...written };
    } catch (err) {
      this.log.warn("email.error", { msg: idHash(id), error: errorKind(err) });
      return { ok: false, email };
    }
  }

  /**
   * Writes the new items: straight on when a trusted sender plainly stated
   * them (or a rules Doc lead time gives a prep task), Proposed otherwise
   * (see `needsConfirming`). Returns null if any write failed, so the
   * message is retried.
   */
  private async write(
    extraction: EmailExtraction,
    footer: string,
    existing: Existing,
    signal: AbortSignal,
    trusted: boolean,
    source: ActivitySource,
    activity: ActivityEntry[],
    matched: ReadonlyMap<number, string | null>,
  ): Promise<{ tasks: number; events: number; duplicates: number } | null> {
    const result = await writeItems({
      extraction,
      matched,
      tasks: this.deps.tasks,
      calendar: this.deps.calendar,
      signal,
      dedupKeys: existing.keys,
      proposed: (item) => needsConfirming(item, { trustedSource: trusted }),
      whyCheck: (item, kind) => whyCheckFor(item, kind, { trustedSource: trusted }),
      taskNotes: (t) => [t.notes.trim(), footer].filter(Boolean).join("\n"),
      eventDetails: (e) => [withoutHint(e.details).trim(), footer].filter(Boolean).join("\n\n"),
    });
    for (const err of result.errors) this.log.error("email.write_failed", { error: errorKind(err) });
    activity.push(...activityFor(result, source));

    // Later messages in this run should be able to refer to what this one added.
    for (const { stored } of result.events) {
      if (stored) {
        existing.ours.push({ kind: "event", id: stored.id, title: stored.title, date: stored.date });
        existing.events.push(stored);
      }
    }
    for (const { stored } of result.tasks) {
      if (stored) existing.ours.push({ kind: "task", id: stored.id, title: stored.title, date: stored.dueDate });
    }

    if (result.errors.length > 0) return null;
    return { tasks: result.tasks.length, events: result.events.length, duplicates: result.duplicates };
  }

  /** PDFs and images up to 10 MB go to Claude. Everything else is listed as not read. */
  private async readAttachments(email: EmailMessage) {
    const attachments: EmailAttachmentForClaude[] = [];
    const unread: string[] = [];
    let total = 0;
    for (const a of email.attachments) {
      const mediaType =
        ACCEPTED_TYPES[a.mimeType] ??
        (a.mimeType === "application/octet-stream" && /\.pdf$/i.test(a.filename) ? "application/pdf" : undefined);
      if (!mediaType) {
        unread.push(`${a.filename} (not a PDF or image)`);
        continue;
      }
      const kind = mediaType === "application/pdf" ? "pdf" : "image";
      if (kind === "image" && a.size < MIN_IMAGE_BYTES) continue;
      if (a.size > MAX_ATTACHMENT_BYTES) {
        unread.push(`${a.filename} (over 10 MB)`);
        continue;
      }
      if (total + a.size > MAX_TOTAL_ATTACHMENT_BYTES) {
        unread.push(`${a.filename} (too many attachments to read at once)`);
        continue;
      }
      const bytes = await this.deps.gmail.getAttachment(email.id, a.attachmentId);
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        unread.push(`${a.filename} (over 10 MB)`);
        continue;
      }
      total += bytes.byteLength;
      attachments.push({ kind, mediaType, data: Buffer.from(bytes).toString("base64"), filename: a.filename });
    }
    this.log.info("email.attachments", {
      msg: idHash(email.id), read: attachments.length, unread: unread.length,
    });
    return { attachments, unread };
  }

  /** After three failures: one Proposed "Sort out" task in Admin. Returns whether it was saved. */
  private async giveUp(id: string, email: EmailMessage | null, hardAt: number): Promise<boolean> {
    const signal = signalAt(hardAt);
    try {
      const stored = await abortable(
        this.deps.tasks.add(
          {
            title: sortOutTitle(email, id),
            dueDate: null,
            project: FALLBACK_PROJECT,
            about: null,
            assignee: null,
            notes: [
              `${GAVE_UP_NOTE} after ${MAX_FAILURES} tries, so it needs a person.`,
              email
                ? provenance(email, { trusted: true, unread: [], timeZone: this.deps.timeZone })
                : `From email (Gmail message ${id}).`,
            ].join("\n"),
          },
          { proposed: true, signal },
        ),
        signal,
      );
      this.log.warn("email.gave_up", { msg: idHash(id) });
      const source = email ? emailSource(email.subject) : { type: "email" as const, label: `Gmail message ${id}` };
      await this.deps.activity?.record([taskEntry("gave_up", stored, source)]);
      return true;
    } catch (err) {
      this.log.error("email.give_up_failed", { msg: idHash(id), error: errorKind(err) });
      return false;
    }
  }

  /**
   * What's already on the board around now: every item counts for spotting
   * duplicates; the service's own go to Claude as titles and dates.
   */
  private async loadExisting(): Promise<Existing> {
    const today = localNow(this.now(), this.deps.timeZone).date;
    const [tasks, events] = await Promise.all([
      this.deps.tasks.listOpen().catch((err: unknown): StoredTask[] => {
        this.log.warn("email.existing_tasks_failed", { error: errorKind(err) });
        return [];
      }),
      this.deps.calendar
        .listBetween(addDays(today, -EXISTING_DAYS_BACK), existingThrough(today))
        .catch((err: unknown): StoredEvent[] => {
          this.log.warn("email.existing_events_failed", { error: errorKind(err) });
          return [];
        }),
    ]);
    return {
      keys: new Set([
        ...tasks.map((t) => duplicateKey("task", t.title, t.dueDate)),
        ...events.map((e) => duplicateKey("event", e.title, e.date)),
      ]),
      ours: [
        ...events
          .filter((e) => e.createdByService)
          .map((e) => ({ kind: "event" as const, id: e.id, title: e.title, date: e.date })),
        ...tasks
          .filter((t) => t.createdByService)
          .map((t) => ({ kind: "task" as const, id: t.id, title: t.title, date: t.dueDate })),
      ],
      theirs: personEvents(events, today, MAX_PERSON_REFS),
      events,
      through: existingThrough(today),
    };
  }
}

function markProcessed(state: ProcessedState, id: string, at: string): ProcessedState {
  const { [id]: _, ...failures } = state.failures;
  return { processed: { ...state.processed, [id]: at }, failures };
}
