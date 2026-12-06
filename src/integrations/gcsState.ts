import { z } from "zod";
import { WHOLE_NUMBER } from "../domain/types.js";
import { withTimeout } from "../abort.js";
import type { GetAccessToken } from "./google.js";
import type { RulesCopy, RulesCopyStore } from "./googleDocRules.js";
import type { Heartbeat, HeartbeatStore } from "../email/heartbeat.js";
import type { LaterRecord, LaterStore, ProcessedState, ProcessedStore } from "./types.js";

/**
 * The email job's memory: one JSON object in a private GCS bucket.
 *
 * Writes use ifGenerationMatch, so if two runs overlap, the second one to
 * write is refused instead of overwriting the first one's progress.
 */

export const STATE_OBJECT = "state/email-processed.json";
const API = "https://storage.googleapis.com";
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * Entries are dropped this long after the message was processed (the stored
 * time), not after it was sent. Gmail search looks back 7 days, or at most
 * MAX_LOOKBACK_DAYS (28) on a manual run, so a marker always outlasts any
 * window that could find its message again.
 */
export const KEEP_DAYS = 30;

const StateSchema = z.object({
  processed: z.record(z.string(), z.string()).default({}),
  failures: z.record(z.string(), z.object({ count: z.number().refine(Number.isInteger, WHOLE_NUMBER).nonnegative(), lastAt: z.string() })).default({}),
});
const UploadSchema = z.object({ generation: z.string() });

export interface GcsProcessedStoreOptions {
  bucket: string;
  getAccessToken: GetAccessToken;
  fetch?: typeof fetch;
  now?: () => Date;
}

/**
 * One JSON object in a GCS bucket, read with its generation and written only
 * if nobody else has written since (ifGenerationMatch). Used for the email
 * job's record of processed messages and the board's sessions.
 */
export class GcsJsonObject<T> {
  private readonly fetch: typeof fetch;

  constructor(
    private readonly options: {
      bucket: string;
      object: string;
      schema: z.ZodType<T>;
      /** The value when the object doesn't exist yet. */
      empty: () => T;
      getAccessToken: GetAccessToken;
      fetch?: typeof fetch;
    },
  ) {
    this.fetch = options.fetch ?? fetch;
  }

  async load(): Promise<{ value: T; generation: string }> {
    const { bucket, object } = this.options;
    const url = `${API}/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}?alt=media`;
    const res = await this.fetch(url, {
      headers: { Authorization: `Bearer ${await this.options.getAccessToken()}` },
      signal: withTimeout(undefined, REQUEST_TIMEOUT_MS),
    });
    // Generation "0" means "doesn't exist yet": a write then only succeeds if it still doesn't.
    if (res.status === 404) return { value: this.options.empty(), generation: "0" };
    if (!res.ok) throw gcsError("load", res.status);
    const generation = res.headers.get("x-goog-generation");
    if (!generation) throw new Error("GCS response had no generation");
    return { value: this.options.schema.parse(await res.json()), generation };
  }

  /** Returns the new generation, or null if someone else saved first. */
  async save(value: T, generation: string): Promise<string | null> {
    const { bucket, object } = this.options;
    const params = new URLSearchParams({ uploadType: "media", name: object, ifGenerationMatch: generation });
    const res = await this.fetch(`${API}/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?${params}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await this.options.getAccessToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(value),
      signal: withTimeout(undefined, REQUEST_TIMEOUT_MS),
    });
    if (res.status === 412) return null;
    if (!res.ok) throw gcsError("save", res.status);
    return UploadSchema.parse(await res.json()).generation;
  }
}

export class GcsProcessedStore implements ProcessedStore {
  private readonly object: GcsJsonObject<ProcessedState>;
  private readonly now: () => Date;

  constructor(options: GcsProcessedStoreOptions) {
    this.now = options.now ?? (() => new Date());
    this.object = new GcsJsonObject({
      bucket: options.bucket,
      object: STATE_OBJECT,
      schema: StateSchema,
      empty: () => ({ processed: {}, failures: {} }),
      getAccessToken: options.getAccessToken,
      fetch: options.fetch,
    });
  }

  async load(): Promise<{ state: ProcessedState; generation: string }> {
    const { value, generation } = await this.object.load();
    return { state: value, generation };
  }

  save(state: ProcessedState, generation: string): Promise<string | null> {
    return this.object.save(prune(state, this.now()), generation);
  }
}

export const RULES_COPY_OBJECT = "state/rules-cache.json";
/** The settings Sheet's last good bundle (#231), kept the same way as the rules Doc's copy. */
export const SETTINGS_COPY_OBJECT = "state/settings-cache.json";
const RulesCopySchema = z.object({ text: z.string(), fetchedAt: z.string() }).nullable();

/**
 * The rules Doc's last good copy, kept in the same private bucket so a fresh
 * start of the service has the family's rules straight away.
 */
export class GcsRulesCopyStore implements RulesCopyStore {
  private readonly object: GcsJsonObject<RulesCopy | null>;

  constructor(options: { bucket: string; getAccessToken: GetAccessToken; fetch?: typeof fetch; object?: string }) {
    this.object = new GcsJsonObject<RulesCopy | null>({
      bucket: options.bucket,
      object: options.object ?? RULES_COPY_OBJECT,
      schema: RulesCopySchema,
      empty: () => null,
      getAccessToken: options.getAccessToken,
      fetch: options.fetch,
    });
  }

  async load(): Promise<RulesCopy | null> {
    return (await this.object.load()).value;
  }

  /**
   * Overwrites the stored copy. If another instance saved in between, its
   * copy is just as fresh, so a clash is fine and nothing is retried.
   */
  async save(copy: RulesCopy): Promise<void> {
    const { generation } = await this.object.load();
    await this.object.save(copy, generation);
  }
}

export const HEARTBEAT_OBJECT = "state/heartbeat.json";
const HeartbeatSchema = z.object({ lastSuccessAt: z.string().nullable(), alertedFor: z.string().nullable() });

/** When the email job last succeeded, for the quiet-job check. */
export class GcsHeartbeatStore implements HeartbeatStore {
  private readonly object: GcsJsonObject<Heartbeat>;

  constructor(options: { bucket: string; getAccessToken: GetAccessToken; fetch?: typeof fetch }) {
    this.object = new GcsJsonObject<Heartbeat>({
      bucket: options.bucket,
      object: HEARTBEAT_OBJECT,
      schema: HeartbeatSchema,
      empty: () => ({ lastSuccessAt: null, alertedFor: null }),
      getAccessToken: options.getAccessToken,
      fetch: options.fetch,
    });
  }

  async load(): Promise<Heartbeat> {
    return (await this.object.load()).value;
  }

  /** Overwrites it. A clash means another instance just wrote an equally fresh value, which is fine. */
  async save(heartbeat: Heartbeat): Promise<void> {
    const { generation } = await this.object.load();
    await this.object.save(heartbeat, generation);
  }
}

export const LATER_OBJECT = "state/alexa-later.json";
/** A background capture is only asked about for a minute or two; an hour is plenty. */
export const LATER_KEEP_MS = 60 * 60_000;
const SAVE_TRIES = 4;

const LaterRecordSchema = z.object({
  status: z.enum(["waiting", "running", "done", "failed", "cancelled", "removed"]),
  createdAt: z.string(),
  sortingTaskId: z.string().nullable(),
  summary: z.string().nullable(),
  items: z.array(z.object({ kind: z.enum(["task", "event"]), id: z.string() })),
});
const LaterFileSchema = z.object({ captures: z.record(z.string(), LaterRecordSchema).default({}) });
type LaterFile = z.infer<typeof LaterFileSchema>;

/**
 * Alexa captures finishing in the background (#143), by ID: one small JSON
 * object, so "yes" and "no" on any instance see the job's progress. Each
 * change is a read and a generation-checked write, tried again if another
 * instance saved in between. Records older than an hour are dropped.
 */
export class GcsLaterStore implements LaterStore {
  private readonly object: GcsJsonObject<LaterFile>;
  private readonly now: () => Date;

  constructor(options: { bucket: string; getAccessToken: GetAccessToken; fetch?: typeof fetch; now?: () => Date }) {
    this.now = options.now ?? (() => new Date());
    this.object = new GcsJsonObject<LaterFile>({
      bucket: options.bucket,
      object: LATER_OBJECT,
      schema: LaterFileSchema,
      empty: () => ({ captures: {} }),
      getAccessToken: options.getAccessToken,
      fetch: options.fetch,
    });
  }

  async get(id: string): Promise<LaterRecord | null> {
    return (await this.object.load()).value.captures[id] ?? null;
  }

  async change(id: string, change: (record: LaterRecord | null) => LaterRecord | null): Promise<LaterRecord | null> {
    for (let i = 0; i < SAVE_TRIES; i++) {
      const { value, generation } = await this.object.load();
      const before = value.captures[id] ?? null;
      const after = change(before);
      if (after === null || after === before) return before;
      const cutoff = this.now().getTime() - LATER_KEEP_MS;
      const kept = Object.entries(value.captures).filter(([k, r]) => k !== id && Date.parse(r.createdAt) >= cutoff);
      if ((await this.object.save({ captures: { ...Object.fromEntries(kept), [id]: after } }, generation)) !== null) return after;
    }
    throw Object.assign(new Error("Couldn't save the background capture's record"), { name: "GcsClash" });
  }
}

/** Drops entries older than KEEP_DAYS. */
export function prune(state: ProcessedState, now: Date): ProcessedState {
  const cutoff = now.getTime() - KEEP_DAYS * 86_400_000;
  const recent = (iso: string) => {
    const t = Date.parse(iso);
    return !Number.isNaN(t) && t >= cutoff;
  };
  return {
    processed: Object.fromEntries(Object.entries(state.processed).filter(([, at]) => recent(at))),
    failures: Object.fromEntries(Object.entries(state.failures).filter(([, f]) => recent(f.lastAt))),
  };
}

function gcsError(what: string, status: number): Error {
  return Object.assign(new Error(`GCS ${what} returned ${status}`), { name: "GcsError", status });
}
