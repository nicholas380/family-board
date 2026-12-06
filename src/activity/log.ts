import { randomUUID } from "node:crypto";
import { z } from "zod";
import { abortable } from "../abort.js";
import { updateVersioned, type VersionedStore } from "../integrations/versioned.js";
import type { StoredEvent, StoredTask } from "../integrations/types.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";

/**
 * The activity log: what the service and the board did to tasks and events,
 * one record per item, for the Inbox (#68), suggested changes (#72) and the
 * change engine (#60).
 *
 * - One JSON array, `state/activity.json` in STATE_BUCKET, oldest first.
 *   Every write is a read-modify-write with ifGenerationMatch, retried on a
 *   clash, so writers running at once (email job, voice, Alexa, share, the
 *   board) don't lose each other's records.
 * - Each write drops records older than KEEP_DAYS and keeps at most
 *   MAX_RECORDS, so a burst can't make the file huge.
 * - Titles and email subjects can carry the children's details. They are
 *   kept only in this file in the family's own bucket. Log lines about the
 *   log carry counts, timings and error kinds, never titles.
 * - Writing is never allowed to fail a capture: `record` catches everything
 *   and logs a WARNING instead.
 */

export const ACTIVITY_OBJECT = "state/activity.json";
export const KEEP_DAYS = 14;
export const MAX_RECORDS = 500;
/** `details` in a change is cut to this many characters each side. */
export const DETAILS_MAX = 200;

export const ACTIVITY_ACTIONS = [
  "added",
  "proposed",
  "changed",
  "cancelled",
  "confirmed",
  "dismissed",
  /** A change suggested for a person's event; nothing was written to it (#81, see changes/suggest.ts). */
  "suggested",
  "gave_up",
  /**
   * A Proposed task ticked done on the board before anyone checked it
   * (#104), and the Undo of that tick. Not Inbox rows themselves: the Inbox
   * goes by whether the task is open.
   */
  "completed",
  "reopened",
  /** Who's doing a task was changed or let go of on the board (#110). Not an Inbox row. */
  "claim_changed",
  /** Who an event is about was set or cleared on the board (#132). Not an Inbox row. */
  "about_changed",
  /** A task was moved between Admin, Home and Kids on the board (#168). Not an Inbox row. */
  "project_changed",
  /**
   * A task made into an event, or an event into a task, on the board
   * (#162): recorded on the new item. Not an Inbox row.
   */
  "converted",
  /**
   * An item from a shared file that couldn't be written (#117). There's no
   * item, so `item.id` is "": the Inbox shows it from the record alone.
   */
  "failed",
] as const;
export type ActivityAction = (typeof ACTIVITY_ACTIONS)[number];

export const CHANGE_FIELDS = ["title", "date", "startTime", "endTime", "location", "details", "dueDate"] as const;
export type ChangeField = (typeof CHANGE_FIELDS)[number];

const FromToSchema = z.object({ from: z.string().nullable(), to: z.string().nullable() });

export const ActivityRecordSchema = z.object({
  /** Random, so the Inbox can mark a record "Seen". */
  id: z.string().min(1),
  /** ISO time. */
  at: z.string().refine((s) => !Number.isNaN(Date.parse(s)), "Expected an ISO time"),
  action: z.enum(ACTIVITY_ACTIONS),
  item: z.object({
    kind: z.enum(["task", "event"]),
    id: z.string(),
    title: z.string(),
    /** For a prep task: the event it's for. */
    forEventId: z.string().optional(),
  }),
  /** Where the item is after the action. */
  where: z.object({
    project: z.string().optional(),
    due: z.string().optional(),
    date: z.string().optional(),
    time: z.string().optional(),
    endTime: z.string().optional(),
  }),
  source: z.object({
    type: z.enum(["email", "voice", "alexa", "share", "board", "chat"]),
    /** The email subject, "Said by Sam", "Shared by Sam (PDF)", "Sent by Alex from ChatGPT", or the board screen's name. */
    label: z.string(),
  }),
  /** Only the fields that changed. */
  change: z.partialRecord(z.enum(CHANGE_FIELDS), FromToSchema).optional(),
  /** One line, e.g. the email's reason for an update. */
  reason: z.string().optional(),
});
export type ActivityRecord = z.infer<typeof ActivityRecordSchema>;
/** A record before it's written: the log gives it its id and time. */
export type ActivityEntry = Omit<ActivityRecord, "id" | "at">;
export type ActivitySource = ActivityRecord["source"];
export type ActivityChange = NonNullable<ActivityRecord["change"]>;

/**
 * The file. A record that doesn't match the schema (say, one written by a
 * newer version mid-deploy) is skipped rather than making the whole file
 * unreadable.
 */
export const ActivityFileSchema = z
  .array(z.unknown())
  .transform((list) => list.flatMap((r) => {
    const parsed = ActivityRecordSchema.safeParse(r);
    return parsed.success ? [parsed.data] : [];
  }));

export const emptyActivity = (): ActivityRecord[] => [];

/** Thrown when the file kept changing under us. */
export class ActivityBusyError extends Error {
  override name = "ActivityBusyError";
}

/** What capture, share, the email job and the board are given. */
export interface ActivityRecorder {
  /**
   * Appends the entries in one write. Never throws: a failure or timeout is
   * logged as a WARNING (`activity.write_failed`) and the entries are dropped.
   * `timeoutMs` caps the wait; 0 or less drops them at once.
   */
  record(entries: ActivityEntry[], options?: { timeoutMs?: number }): Promise<void>;
}

/** Reading the log back, for dedupe (see changes/suggest.ts). */
export interface ActivityReader {
  /** Newest first. */
  list(options?: { since?: Date; limit?: number }): Promise<ActivityRecord[]>;
}

export interface ActivityLogDeps {
  store: VersionedStore<ActivityRecord[]>;
  log?: Logger;
  now?: () => Date;
  newId?: () => string;
  /** Milliseconds, for timing writes. */
  clock?: () => number;
}

export class ActivityLog implements ActivityRecorder, ActivityReader {
  private readonly log: Logger;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly clock: () => number;

  constructor(private readonly deps: ActivityLogDeps) {
    this.log = deps.log ?? defaultLog;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? randomUUID;
    this.clock = deps.clock ?? Date.now;
  }

  /** Appends the entries in one write, pruning as it goes. Throws on failure. */
  async append(entries: ActivityEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const at = this.now().toISOString();
    // Made once, so a retry after a clash writes the same records.
    const records = entries.map((e) => ActivityRecordSchema.parse({ ...e, id: this.newId(), at }));
    await updateVersioned(
      this.deps.store,
      (list) => {
        list.push(...records);
      },
      { tidy: (list) => prune(list, this.now()), busy: () => new ActivityBusyError("Activity log kept changing") },
    );
  }

  async record(entries: ActivityEntry[], options: { timeoutMs?: number } = {}): Promise<void> {
    if (entries.length === 0) return;
    const started = this.clock();
    const { timeoutMs } = options;
    try {
      if (timeoutMs !== undefined && timeoutMs <= 0) throw Object.assign(new Error("No time left"), { name: "TimeoutError" });
      const write = this.append(entries);
      // A write we stop waiting for may still land; it's never retried, so it can't be doubled.
      write.catch(() => {});
      await (timeoutMs === undefined ? write : abortable(write, AbortSignal.timeout(timeoutMs)));
      this.log.info("activity.written", { count: entries.length, ms: this.clock() - started });
    } catch (err) {
      this.log.warn("activity.write_failed", { count: entries.length, error: errorKind(err), ms: this.clock() - started });
    }
  }

  /** Newest first. Pruned as it's read, so nothing older than KEEP_DAYS is returned. */
  async list(options: { since?: Date; limit?: number } = {}): Promise<ActivityRecord[]> {
    const { value } = await this.deps.store.load();
    const since = options.since?.getTime() ?? -Infinity;
    const newest = prune(value, this.now())
      .filter((r) => Date.parse(r.at) >= since)
      .reverse()
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return options.limit === undefined ? newest : newest.slice(0, Math.max(0, options.limit));
  }
}

/** Drops records older than KEEP_DAYS, then keeps the newest MAX_RECORDS. */
export function prune(list: ActivityRecord[], now: Date): ActivityRecord[] {
  const cutoff = now.getTime() - KEEP_DAYS * 86_400_000;
  const recent = list.filter((r) => Date.parse(r.at) >= cutoff);
  return recent.length > MAX_RECORDS ? recent.slice(-MAX_RECORDS) : recent;
}

// ---------------------------------------------------------------------------
// Building entries
// ---------------------------------------------------------------------------

type TaskLike = Pick<StoredTask, "id" | "title" | "project" | "dueDate"> & { forEventId?: string | null };
type EventLike = Pick<StoredEvent, "id" | "title" | "date" | "startTime" | "endTime">;

/** `item` and `where` for a task as it is now. */
export function taskEntry(action: ActivityAction, t: TaskLike, source: ActivitySource): ActivityEntry {
  return {
    action,
    item: { kind: "task", id: t.id, title: t.title, ...(t.forEventId ? { forEventId: t.forEventId } : {}) },
    where: { project: t.project, ...(t.dueDate ? { due: t.dueDate } : {}) },
    source,
  };
}

/** `item` and `where` for an event as it is now. */
export function eventEntry(action: ActivityAction, e: EventLike, source: ActivitySource): ActivityEntry {
  return {
    action,
    item: { kind: "event", id: e.id, title: e.title },
    where: {
      date: e.date,
      ...(e.startTime ? { time: e.startTime } : {}),
      ...(e.endTime ? { endTime: e.endTime } : {}),
    },
    source,
  };
}

/** A from/to pair for `change`, with `details` cut to DETAILS_MAX each side. */
export function fromTo(field: ChangeField, from: string | null, to: string | null): { from: string | null; to: string | null } {
  if (field !== "details") return { from, to };
  return { from: clip(from), to: clip(to) };
}

function clip(text: string | null): string | null {
  if (text === null) return null;
  return text.length <= DETAILS_MAX ? text : `${text.slice(0, DETAILS_MAX - 1).trimEnd()}…`;
}
