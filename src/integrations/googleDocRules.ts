import { z } from "zod";
import { errorKind, log as defaultLog, type Logger } from "../log.js";
import type { GetAccessToken } from "./google.js";
import type { RulesSource } from "./types.js";

/**
 * The "Family Board rules" Google Doc, read as plain text through the Docs API.
 *
 * Read on every run so edits take effect straight away. If a read fails
 * (Google is down, the Doc isn't shared, or it's slow), the last good copy is
 * used instead. If there has never been a good copy, capture carries on with
 * no family rules and an error in the logs.
 *
 * The last good copy is also saved outside the running program (a small JSON
 * object in the state bucket, written only when the text changes), so a
 * fresh start isn't left with nothing:
 * - On a cold start, the stored copy is loaded while the live Doc is fetched.
 *   The live Doc is used if it arrives within `freshWaitMs`; otherwise the
 *   stored copy is used straight away and the live Doc replaces it in memory
 *   when it arrives.
 * - A caller that can't spare the time (Alexa) asks for `preferCopy`: it gets
 *   the copy in memory (or, on a cold start, the stored one) straight away,
 *   and the live Doc is fetched in the background for the next request. An
 *   edit to the Doc then shows one request later.
 * - The copy holds the family's rules, so it stays in the family's own
 *   private bucket and never goes into the repo or the logs.
 */

const API = "https://docs.googleapis.com/v1/documents";
/** Kept short: the rules are read before every Claude call, and Alexa waits at most 8 seconds. */
const READ_TIMEOUT_MS = 1500;
/**
 * The Docs request itself may run this long. A read someone waits on is still
 * cut off at READ_TIMEOUT_MS by the race in `read()`; this only lets the
 * background refresh (which nobody waits for) get through a slow cold start (#120).
 */
const REFRESH_TIMEOUT_MS = 5000;

const DocSchema = z.object({
  body: z.object({ content: z.array(z.unknown()).default([]) }),
});

export type FetchRulesText = () => Promise<string>;

/** A saved copy of the rules Doc's text. */
export interface RulesCopy {
  text: string;
  /** When it was read from the Doc (ISO 8601). */
  fetchedAt: string;
}

/** Where the last good copy is kept between restarts. */
export interface RulesCopyStore {
  load(): Promise<RulesCopy | null>;
  save(copy: RulesCopy): Promise<void>;
}

/** On a cold start, how long to wait for the live Doc before using the stored copy. */
export const FRESH_WAIT_MS = 800;

export interface GoogleDocRulesOptions {
  docId: string | undefined;
  /** Replaces the Docs API call. Tests use this. */
  fetchText?: FetchRulesText;
  getAccessToken?: GetAccessToken;
  fetch?: typeof fetch;
  log?: Logger;
  now?: () => Date;
  readTimeoutMs?: number;
  /** How long the Docs request may run, for the background refresh. Default 5000. */
  refreshTimeoutMs?: number;
  /** Keeps the last good copy between restarts. Optional: without it, the copy lives in memory only. */
  store?: RulesCopyStore;
  freshWaitMs?: number;
  /**
   * The start of every log event's name. "rules" (the default) for the rules
   * Doc; "settings" when this keeps the settings Sheet's bundle (#231).
   */
  logPrefix?: "rules" | "settings";
}

type ReadResult = { text: string; fromFallback: boolean; fetchedAt: Date | null; refreshing?: boolean };
const NO_RULES: ReadResult = { text: "", fromFallback: true, fetchedAt: null };

export class GoogleDocRulesSource implements RulesSource {
  private lastGood: { text: string; fetchedAt: Date } | null = null;
  /** The stored copy, loaded at most once per process. */
  private stored: Promise<RulesCopy | null> | null = null;
  /** The text known to be in the store, so unchanged text isn't written again. */
  private savedText: string | null = null;
  private readonly log: Logger;
  private readonly now: () => Date;
  private readonly fetchText: FetchRulesText | null;
  /** The background fetch `preferCopy` started, so only one runs at a time. */
  private refreshing: Promise<void> | null = null;
  private readonly prefix: "rules" | "settings";

  constructor(private readonly options: GoogleDocRulesOptions) {
    this.log = options.log ?? defaultLog;
    this.prefix = options.logPrefix ?? "rules";
    this.now = options.now ?? (() => new Date());
    this.fetchText = options.fetchText ?? (options.docId ? () => this.fetchFromDocs() : null);
  }

  async read(options: { timeoutMs?: number; preferCopy?: boolean } = {}): Promise<ReadResult> {
    if (!this.fetchText) {
      this.log.warn(`${this.prefix}.not_configured`, { setting: "RULES_DOC_ID" });
      return NO_RULES;
    }
    const started = Date.now();
    const limit = Math.min(this.options.readTimeoutMs ?? READ_TIMEOUT_MS, options.timeoutMs ?? Infinity);

    if (options.preferCopy && this.lastGood) {
      this.refreshInBackground(this.fetchText);
      this.log.info(`${this.prefix}.read`, { chars: this.lastGood.text.length, ms: Date.now() - started, source: "memory" });
      return { text: this.lastGood.text, fromFallback: false, fetchedAt: this.lastGood.fetchedAt };
    }

    // A cold start with somewhere to keep a copy: don't make the first request wait on Google.
    if (!this.lastGood && this.options.store) {
      const freshWaitMs = options.preferCopy ? 0 : (this.options.freshWaitMs ?? FRESH_WAIT_MS);
      return this.coldRead(this.fetchText, limit, started, freshWaitMs);
    }

    try {
      const text = await withTimeout(this.fetchText(), Math.max(0, limit));
      if (!text.trim()) throw new Error("Rules Doc is empty");
      return this.useFresh(text, started);
    } catch (err) {
      const why = failureFields(err);
      if (this.lastGood) {
        // Still working, on an older copy.
        this.log.warn(`${this.prefix}.using_cached_copy`, { ...why, cachedAt: this.lastGood.fetchedAt.toISOString() });
        return { text: this.lastGood.text, fromFallback: true, fetchedAt: this.lastGood.fetchedAt };
      }
      // No family rules at all: this needs someone to look, so it's an ERROR (and alerts).
      this.log.error(`${this.prefix}.unavailable_no_copy`, why);
      return NO_RULES;
    }
  }

  /** First read since the program started, with a store: race the live Doc against the stored copy. */
  private async coldRead(fetchText: FetchRulesText, limit: number, started: number, freshWaitMs: number): Promise<ReadResult> {
    const fresh = fetchText().then((text) => {
      if (!text.trim()) throw new Error("Rules Doc is empty");
      return text;
    });
    fresh.catch(() => undefined); // handled below; this stops an "unhandled rejection" if it fails later
    const storedCopy = this.loadStored();
    const left = () => Math.max(0, limit - (Date.now() - started));

    let firstFailure: unknown;
    try {
      return this.useFresh(await withTimeout(fresh, Math.min(freshWaitMs, left())), started);
    } catch (err) {
      firstFailure = err;
    }

    const copy = await withTimeout(storedCopy, left()).catch(() => null);
    if (copy && copy.text.trim()) {
      const fetchedAt = new Date(copy.fetchedAt);
      this.lastGood = { text: copy.text, fetchedAt };
      if (isTimeout(firstFailure)) {
        this.log.info(`${this.prefix}.read`, { chars: copy.text.length, ms: Date.now() - started, source: "stored" });
      } else {
        this.log.warn(`${this.prefix}.using_stored_copy`, { ...failureFields(firstFailure), storedAt: copy.fetchedAt });
      }
      // Keep the live Doc coming, so the next request has it.
      fresh.then(
        (text) => {
          this.lastGood = { text, fetchedAt: this.now() };
          this.log.info(`${this.prefix}.refreshed`, { chars: text.length, ms: Date.now() - started });
          this.saveIfChanged(text);
        },
        (err: unknown) => this.log.warn(`${this.prefix}.refresh_failed`, failureFields(err)),
      );
      // Only slow, not failed: the live read is still coming, so say so.
      return { text: copy.text, fromFallback: true, fetchedAt, ...(isTimeout(firstFailure) ? { refreshing: true } : {}) };
    }

    // Nothing stored: give the live Doc the rest of the time.
    try {
      return this.useFresh(await withTimeout(fresh, left()), started);
    } catch (err) {
      this.log.error(`${this.prefix}.unavailable_no_copy`, failureFields(err));
      // Too slow, not failed: keep the answer when it comes, so the next read has it.
      if (isTimeout(err)) {
        fresh.then(
          (text) => {
            this.lastGood = { text, fetchedAt: this.now() };
            this.log.info(`${this.prefix}.refreshed`, { chars: text.length, ms: Date.now() - started });
            this.saveIfChanged(text);
          },
          (later: unknown) => this.log.warn(`${this.prefix}.refresh_failed`, failureFields(later)),
        );
      }
      return NO_RULES;
    }
  }

  /** Fetches the live Doc for next time, without making anyone wait. At most one runs at once. */
  private refreshInBackground(fetchText: FetchRulesText): void {
    if (this.refreshing) return;
    const started = Date.now();
    this.refreshing = fetchText()
      .then((text) => {
        if (!text.trim()) throw new Error("Rules Doc is empty");
        this.lastGood = { text, fetchedAt: this.now() };
        this.log.info(`${this.prefix}.refreshed`, { chars: text.length, ms: Date.now() - started });
        this.saveIfChanged(text);
      })
      .catch((err: unknown) => this.log.warn(`${this.prefix}.refresh_failed`, failureFields(err)))
      .finally(() => {
        this.refreshing = null;
      });
  }

  private useFresh(text: string, started: number): ReadResult {
    this.lastGood = { text, fetchedAt: this.now() };
    this.log.info(`${this.prefix}.read`, { chars: text.length, ms: Date.now() - started, source: "doc" });
    this.saveIfChanged(text);
    return { text, fromFallback: false, fetchedAt: this.lastGood.fetchedAt };
  }

  private loadStored(): Promise<RulesCopy | null> {
    const store = this.options.store;
    if (!store) return Promise.resolve(null);
    this.stored ??= store.load().then(
      (copy) => {
        if (copy && this.savedText === null) this.savedText = copy.text;
        return copy;
      },
      (err: unknown) => {
        this.log.warn(`${this.prefix}.stored_copy_unavailable`, { error: errorKind(err) });
        this.stored = null; // try again next time
        return null;
      },
    );
    return this.stored;
  }

  /** Saves the text in the background, only if it differs from what's stored. Never blocks a read. */
  private saveIfChanged(text: string): void {
    const store = this.options.store;
    if (!store) return;
    void (async () => {
      await this.loadStored();
      if (this.savedText === text) return;
      await store.save({ text, fetchedAt: this.now().toISOString() });
      this.savedText = text;
      this.log.info(`${this.prefix}.copy_saved`, { chars: text.length });
    })().catch((err: unknown) => this.log.warn(`${this.prefix}.copy_save_failed`, { error: errorKind(err) }));
  }

  private async fetchFromDocs(): Promise<string> {
    const { docId, getAccessToken } = this.options;
    if (!getAccessToken) throw new Error("No Google credentials for the rules Doc");
    const token = await getAccessToken();
    const res = await (this.options.fetch ?? fetch)(`${API}/${encodeURIComponent(docId!)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(this.options.refreshTimeoutMs ?? REFRESH_TIMEOUT_MS),
    });
    if (!res.ok) throw await DocsApiError.from(res);
    const doc = DocSchema.parse(await res.json());
    return docToText(doc.body.content).replace(/\n{3,}/g, "\n\n").trim();
  }
}

/**
 * Google's error body, as far as we read it: `error.status` and
 * `error.details[].reason`. Nothing else from the body is kept.
 */
const GoogleErrorSchema = z.object({
  error: z.object({
    status: z.string().optional(),
    details: z.array(z.object({ reason: z.string().optional() })).optional(),
  }),
});
/** Google's codes are CONSTANT_CASE (PERMISSION_DENIED, SERVICE_DISABLED). Anything else isn't logged. */
const GOOGLE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

export class DocsApiError extends Error {
  override name = "DocsApiError";
  constructor(
    readonly status: number,
    /** Google's error.status, e.g. PERMISSION_DENIED. */
    readonly googleStatus: string | null,
    /** The first error.details[].reason, e.g. SERVICE_DISABLED. */
    readonly reason: string | null,
  ) {
    super(`Docs API returned ${status}`);
  }

  static async from(res: Response): Promise<DocsApiError> {
    let googleStatus: string | null = null;
    let reason: string | null = null;
    try {
      const parsed = GoogleErrorSchema.safeParse(await res.json());
      if (parsed.success) {
        const s = parsed.data.error.status;
        googleStatus = s && GOOGLE_CODE.test(s) ? s : null;
        reason = parsed.data.error.details?.map((d) => d.reason).find((r) => r && GOOGLE_CODE.test(r)) ?? null;
      }
    } catch {
      // Not JSON: the HTTP status is all we have.
    }
    return new DocsApiError(res.status, googleStatus, reason);
  }
}

/** Why a read failed, safe to log: the error's kind, and Google's status and reason if it was an API error. */
function failureFields(err: unknown) {
  return err instanceof DocsApiError
    ? { error: errorKind(err), status: err.status, googleStatus: err.googleStatus, reason: err.reason }
    : { error: errorKind(err) };
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && err.name === "TimeoutError";
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("Timed out"), { name: "TimeoutError" })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Flattens the Docs API's structure (paragraphs, tables, tables of contents)
 * to plain text. Unknown elements are skipped.
 */
export function docToText(content: unknown[]): string {
  let out = "";
  for (const el of content) {
    if (!el || typeof el !== "object") continue;
    const e = el as Record<string, any>;
    if (e.paragraph?.elements) {
      for (const pe of e.paragraph.elements as any[]) {
        if (typeof pe?.textRun?.content === "string") out += pe.textRun.content;
      }
    } else if (e.table?.tableRows) {
      for (const row of e.table.tableRows as any[]) {
        const cells = ((row?.tableCells ?? []) as any[]).map((cell) =>
          docToText(cell?.content ?? []).replace(/\s*\n\s*/g, " ").trim(),
        );
        out += `${cells.join(" | ")}\n`;
      }
    } else if (e.tableOfContents?.content) {
      out += docToText(e.tableOfContents.content);
    }
  }
  return out;
}
