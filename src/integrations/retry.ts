import { DeadlineError } from "../abort.js";
import type { LogFields, Logger } from "../log.js";

/**
 * Retries for reads from Todoist and Google Calendar.
 *
 * Only reads (GET) are retried. A write that failed may still have happened
 * on the other side, so repeating it could add the same item twice. The one
 * exception is a write the service turned away before doing anything,
 * because we were going too fast (`refusedBeforeWriting`: a 429, or Google
 * Calendar's 403 rateLimitExceeded). Nothing was written, so trying again
 * can't make a second copy. A write that timed out or got a 5xx is never
 * retried.
 *
 * A read is retried after a network error, a timeout, 429 (too many
 * requests) or any 5xx, waiting a little longer each time and honouring
 * Retry-After. The caller's AbortSignal (its time budget) always wins: once
 * it aborts, there are no more tries.
 *
 * Logging: each failed try that will be retried is a WARNING; a read that
 * succeeds after a retry logs one WARNING saying so; only a read that fails
 * every try is an ERROR. So the error alert fires for real outages, not for a
 * single blip. A read nobody is waiting for (the start-up warm-up) passes
 * `failLevel: "warn"`, since the next real request tries again.
 */

export interface RetryPolicy {
  /** How long to wait before each retry. Its length is the number of retries. */
  delaysMs: readonly number[];
  /** Retry-After is honoured up to this long; a longer one gives up instead. */
  maxRetryAfterMs: number;
}

export const READ_RETRY: RetryPolicy = { delaysMs: [500, 1500], maxRetryAfterMs: 5000 };

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** Waits, but stops with a DeadlineError as soon as `signal` aborts. */
export const sleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DeadlineError());
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DeadlineError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** Retry-After as milliseconds: either whole seconds or an HTTP date. Null if missing or unreadable. */
export function retryAfterMs(header: string | null, now: number = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

export interface AttemptFailure {
  error: Error;
  /** Whether trying again could help (network error, timeout, 429, 5xx). */
  retryable: boolean;
  /** From the response's Retry-After header, if any. */
  retryAfterMs?: number | null;
  /** Safe fields describing the failure for the logs (status or error kind). */
  fields: LogFields;
  /** The attempt already logged this failure in its own words (e.g. calendar.no_access). */
  alreadyLogged?: boolean;
  /**
   * The service said no before doing anything (rate limited), so even a
   * write may be tried again. Never set this for a timeout, a network error
   * or a 5xx: those writes may have happened.
   */
  refusedBeforeWriting?: boolean;
}

export type Attempt<T> = () => Promise<{ ok: true; value: T } | { ok: false; failure: AttemptFailure }>;

export interface RetryOptions {
  /** "todoist" or "calendar": the log message prefix. */
  service: string;
  method: string;
  /**
   * The request changes nothing on the other side even though it isn't a GET
   * (fetching an access token), so it may be retried like a read.
   */
  idempotent?: boolean;
  signal?: AbortSignal;
  log: Logger;
  policy?: RetryPolicy;
  sleep?: Sleep;
  /** How to log a read that failed every try. "warn" when nobody is waiting on it. Default "error". */
  failLevel?: "error" | "warn";
}

export async function withReadRetries<T>(attempt: Attempt<T>, options: RetryOptions): Promise<T> {
  const policy = options.policy ?? READ_RETRY;
  const wait = options.sleep ?? sleep;
  const { service, method, log } = options;
  const isRead = method === "GET" || options.idempotent === true;
  const started = Date.now();
  const logFailed = (fields: LogFields) =>
    options.failLevel === "warn" ? log.warn(`${service}.request_failed`, fields) : log.error(`${service}.request_failed`, fields);

  for (let tries = 1; ; tries++) {
    const result = await attempt();
    if (result.ok) {
      if (tries > 1) log.warn(`${service}.request_recovered`, { method, attempts: tries, ms: Date.now() - started });
      return result.value;
    }

    const f = result.failure;
    const delay = policy.delaysMs[tries - 1];
    const waitMs = delay === undefined ? 0 : Math.max(delay, f.retryAfterMs ?? 0);
    const giveUp =
      !(isRead || f.refusedBeforeWriting === true) ||
      !f.retryable ||
      delay === undefined ||
      options.signal?.aborted === true ||
      (f.retryAfterMs ?? 0) > policy.maxRetryAfterMs;

    if (giveUp) {
      if (!f.alreadyLogged) {
        logFailed({ method, ...f.fields, attempts: tries, ms: Date.now() - started });
      }
      throw f.error;
    }

    log.warn(`${service}.request_retry`, { method, ...f.fields, attempt: tries, waitMs });
    try {
      await wait(waitMs, options.signal);
    } catch (err) {
      // The caller's time ran out while waiting: this is the last word on the read.
      logFailed({ method, ...f.fields, attempts: tries, ms: Date.now() - started, cutShort: true });
      throw err;
    }
  }
}
