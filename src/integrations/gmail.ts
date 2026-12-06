import { z } from "zod";
import { withTimeout } from "../abort.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";
import type { GetAccessToken } from "./google.js";
import { isRetryableStatus, withReadRetries, type AttemptFailure, type RetryPolicy, type Sleep } from "./retry.js";
import type { EmailAttachmentInfo, EmailMessage, GmailReader } from "./types.js";

/**
 * Read-only access to the family's Gmail.
 *
 * Authentication is domain-wide delegation without a key file: the service
 * account (family-board-runner) asks the IAM Credentials API to sign a JWT
 * that says "act as GMAIL_USER with gmail.readonly", then swaps that JWT for
 * an access token. No service-account key is ever created or stored.
 */

export const GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const IAM_URL = "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts";
const GMAIL_URL = "https://gmail.googleapis.com/gmail/v1/users/me";
const REQUEST_TIMEOUT_MS = 15_000;
/** Refresh this long before the token says it expires. */
const EXPIRY_MARGIN_MS = 5 * 60_000;
/** The job's normal window, in days. A manually triggered run may look further back, up to MAX_LOOKBACK_DAYS. */
export const DEFAULT_LOOKBACK_DAYS = 7;
/**
 * The widest window a manual run may use. Kept below the processed-marker
 * pruning (KEEP_DAYS in gcsState.ts, counted from when a message was
 * processed), so a wide run never re-reads a message it already handled.
 */
export const MAX_LOOKBACK_DAYS = 28;
const MAX_BODY_CHARS = 50_000;

// ---------------------------------------------------------------------------
// Delegated access token
// ---------------------------------------------------------------------------

export interface DelegatedTokenOptions {
  /** The Workspace user to act as. */
  subject: string;
  /** The service account's own email, which signs the JWT. */
  getServiceAccountEmail: () => Promise<string>;
  /** An ADC token for the service account itself, allowed to call signJwt. */
  getAdcToken: GetAccessToken;
  fetch?: typeof fetch;
  now?: () => number;
  log?: Logger;
  /** How a failed token request is retried. Tests pass short delays. */
  retryPolicy?: RetryPolicy;
  sleep?: Sleep;
}

/**
 * One retry, after 2 seconds. Each try can take up to two requests of
 * REQUEST_TIMEOUT_MS, so the worst case is about a minute, well inside the
 * scheduler's 300-second deadline (docs/email-job-setup.md).
 */
const TOKEN_RETRY: RetryPolicy = { delaysMs: [2000], maxRetryAfterMs: 5000 };

const SignJwtSchema = z.object({ signedJwt: z.string() });
const TokenSchema = z.object({ access_token: z.string(), expires_in: z.number() });

export class DelegatedGmailToken {
  private cached: { token: string; expiresAt: number } | null = null;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly log: Logger;

  constructor(private readonly options: DelegatedTokenOptions) {
    this.fetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? defaultLog;
  }

  /**
   * Google's auth backend sometimes fails for a moment (a 500, or a request
   * that hangs until our timeout), so a timeout, network error, 429 or 5xx
   * is tried once more after a pause. Getting a token changes nothing, so
   * trying again is safe. A 4xx such as 401 is Google's real answer and is
   * not retried. The final failure is logged by the caller (gmail.request_failed,
   * with the step and Google's reason), so it isn't logged here as well.
   */
  readonly getToken: GetAccessToken = async () => {
    if (this.cached && this.now() < this.cached.expiresAt - EXPIRY_MARGIN_MS) return this.cached.token;
    return withReadRetries(() => this.attempt(), {
      service: "gmail_token",
      method: "POST",
      idempotent: true,
      log: this.log,
      policy: this.options.retryPolicy ?? TOKEN_RETRY,
      sleep: this.options.sleep,
    });
  };

  private async attempt(): Promise<{ ok: true; value: string } | { ok: false; failure: AttemptFailure }> {
    try {
      return { ok: true, value: await this.fetchToken() };
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const status = (err as { status?: unknown }).status;
      const retryable =
        error.name === "GoogleAuthError" && typeof status === "number" ? isRetryableStatus(status) : error.name !== "ZodError";
      return { ok: false, failure: { error, retryable, alreadyLogged: true, fields: { error: errorKind(err), ...authFields(err) } } };
    }
  }

  private async fetchToken(): Promise<string> {
    const serviceAccount = await this.options.getServiceAccountEmail();
    const iat = Math.floor(this.now() / 1000);
    const claims = {
      iss: serviceAccount,
      sub: this.options.subject,
      scope: GMAIL_READONLY_SCOPE,
      aud: TOKEN_URL,
      iat,
      exp: iat + 3600,
    };

    const signRes = await this.fetch(`${IAM_URL}/${encodeURIComponent(serviceAccount)}:signJwt`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await this.options.getAdcToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ payload: JSON.stringify(claims) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!signRes.ok) throw await httpFailure("signJwt", signRes);
    const { signedJwt } = SignJwtSchema.parse(await signRes.json());

    const tokenRes = await this.fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: signedJwt,
      }).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!tokenRes.ok) throw await httpFailure("token exchange", tokenRes);
    const token = TokenSchema.parse(await tokenRes.json());

    this.cached = { token: token.access_token, expiresAt: this.now() + token.expires_in * 1000 };
    return token.access_token;
  }
}

function httpError(what: string, status: number, detail?: string): Error {
  return Object.assign(new Error(`${what} returned ${status}`), { name: "GoogleAuthError", status, stage: what, ...(detail ? { detail } : {}) });
}

const ErrorBodySchema = z.object({
  error: z.union([z.string(), z.object({ message: z.string().optional(), status: z.string().optional() })]).optional(),
  error_description: z.string().optional(),
});

/**
 * An auth failure that says which step failed and what Google said (for
 * example "unauthorized_client: Client is unauthorized to retrieve access
 * tokens using this method"). Google's error bodies carry a code and a
 * sentence, never credentials; the text is cut short and never throws.
 */
async function httpFailure(what: string, res: Response): Promise<Error> {
  let detail: string | undefined;
  try {
    const body = ErrorBodySchema.safeParse(JSON.parse(await res.text()));
    if (body.success) {
      const e = body.data.error;
      const code = typeof e === "string" ? e : [e?.status, e?.message].filter(Boolean).join(": ");
      detail = [code, body.data.error_description].filter(Boolean).join(": ").slice(0, 300) || undefined;
    }
  } catch {
    // No readable body: the status and stage still say what failed.
  }
  return httpError(what, res.status, detail);
}

/** The extra fields an auth error carries, for the log. */
function authFields(err: unknown): { stage?: string; detail?: string } {
  const { stage, detail } = (err ?? {}) as { stage?: unknown; detail?: unknown };
  return {
    ...(typeof stage === "string" ? { stage } : {}),
    ...(typeof detail === "string" ? { detail } : {}),
  };
}

// ---------------------------------------------------------------------------
// Gmail reader
// ---------------------------------------------------------------------------

const LabelsSchema = z.object({ labels: z.array(z.object({ id: z.string(), name: z.string() })).default([]) });
const ListSchema = z.object({
  messages: z.array(z.object({ id: z.string() })).default([]),
  nextPageToken: z.string().optional(),
});
const MinimalSchema = z.object({ id: z.string(), internalDate: z.string() });

interface Part {
  mimeType?: string;
  filename?: string;
  headers?: { name: string; value: string }[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: Part[];
}
const PartSchema: z.ZodType<Part> = z.lazy(() =>
  z.object({
    mimeType: z.string().optional(),
    filename: z.string().optional(),
    headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
    body: z
      .object({ size: z.number().optional(), data: z.string().optional(), attachmentId: z.string().optional() })
      .optional(),
    parts: z.array(PartSchema).optional(),
  }),
);
const FullSchema = z.object({
  id: z.string(),
  internalDate: z.string(),
  labelIds: z.array(z.string()).default([]),
  payload: PartSchema,
});
const AttachmentSchema = z.object({ data: z.string() });

export interface GoogleGmailReaderOptions {
  /** Label names to read, from GMAIL_LABELS. */
  labels: string[];
  getAccessToken: GetAccessToken;
  fetch?: typeof fetch;
  log?: Logger;
}

export class GoogleGmailReader implements GmailReader {
  private readonly fetch: typeof fetch;
  private readonly log: Logger;
  private labelIds: Promise<Map<string, string>> | null = null;

  constructor(private readonly options: GoogleGmailReaderOptions) {
    this.fetch = options.fetch ?? fetch;
    this.log = options.log ?? defaultLog;
  }

  /**
   * One search per label, with the label given by ID rather than by name in
   * the query: Gmail's search syntax for names with spaces and slashes is
   * fiddly, and IDs are exact. Results are merged, so a message in two of
   * the labels appears once.
   */
  async listNew(options: { exclude?: ReadonlySet<string>; lookbackDays?: number } = {}): Promise<{ id: string; receivedAt: Date }[]> {
    const days = options.lookbackDays ?? DEFAULT_LOOKBACK_DAYS;
    if (!Number.isInteger(days) || days < 1 || days > MAX_LOOKBACK_DAYS) throw new RangeError(`lookbackDays must be 1 to ${MAX_LOOKBACK_DAYS}`);
    const ids = await this.resolveLabels();
    const found = new Set<string>();
    for (const labelId of ids.keys()) {
      let pageToken: string | undefined;
      do {
        const params = new URLSearchParams({ labelIds: labelId, q: `newer_than:${days}d`, maxResults: "500" });
        if (pageToken) params.set("pageToken", pageToken);
        const page = ListSchema.parse(await this.get(`/messages?${params}`));
        for (const m of page.messages) found.add(m.id);
        pageToken = page.nextPageToken;
      } while (pageToken);
    }

    const wanted = [...found].filter((id) => !options.exclude?.has(id));
    const dated = await Promise.all(
      wanted.map(async (id) => {
        const m = MinimalSchema.parse(await this.get(`/messages/${encodeURIComponent(id)}?format=minimal`));
        return { id: m.id, receivedAt: new Date(Number(m.internalDate)) };
      }),
    );
    return dated.sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
  }

  async getMessage(id: string): Promise<EmailMessage> {
    const m = FullSchema.parse(await this.get(`/messages/${encodeURIComponent(id)}?format=full`));
    const labels = await this.resolveLabels();
    const header = (name: string) =>
      m.payload.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";

    const sent = Date.parse(header("Date"));
    return {
      id: m.id,
      subject: header("Subject").trim() || "(no subject)",
      fromAddress: parseAddress(header("From")),
      sentAt: Number.isNaN(sent) ? new Date(Number(m.internalDate)) : new Date(sent),
      labels: m.labelIds.flatMap((lid) => (labels.has(lid) ? [labels.get(lid)!] : [])),
      text: bodyText(m.payload).slice(0, MAX_BODY_CHARS),
      attachments: attachmentsOf(m.payload),
    };
  }

  async getAttachment(messageId: string, attachmentId: string): Promise<Uint8Array> {
    const a = AttachmentSchema.parse(
      await this.get(`/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}`),
    );
    return Buffer.from(a.data, "base64url");
  }

  /** Configured label name -> Gmail label ID, looked up once. */
  private resolveLabels(): Promise<Map<string, string>> {
    this.labelIds ??= (async () => {
      const { labels } = LabelsSchema.parse(await this.get("/labels"));
      const byId = new Map<string, string>();
      const missing: string[] = [];
      for (const name of this.options.labels) {
        const label = labels.find((l) => l.name === name);
        if (label) byId.set(label.id, name);
        else missing.push(name);
      }
      if (missing.length > 0) throw new Error(`Gmail labels not found: ${missing.join(", ")}`);
      return byId;
    })().catch((err: unknown) => {
      this.labelIds = null;
      throw err;
    });
    return this.labelIds;
  }

  /** The only HTTP method this class uses is GET. */
  private async get(path: string): Promise<unknown> {
    const started = Date.now();
    let res: Response;
    try {
      res = await this.fetch(`${GMAIL_URL}${path}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${await this.options.getAccessToken()}` },
        signal: withTimeout(undefined, REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      this.log.error("gmail.request_failed", { ms: Date.now() - started, error: errorKind(err), ...authFields(err) });
      throw err;
    }
    if (!res.ok) {
      this.log.error("gmail.request_failed", { status: res.status, ms: Date.now() - started });
      throw httpError("Gmail", res.status);
    }
    return res.json();
  }
}

// ---------------------------------------------------------------------------
// MIME helpers
// ---------------------------------------------------------------------------

/** "Name <a@b.com>" or "a@b.com" -> "a@b.com". */
export function parseAddress(from: string): string {
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(from);
  const bare = /[^\s<>"]+@[^\s<>"]+/.exec(from);
  return (angle?.[1] ?? bare?.[0] ?? "").toLowerCase();
}

function walk(part: Part, visit: (p: Part) => void) {
  visit(part);
  for (const child of part.parts ?? []) walk(child, visit);
}

function isAttachment(part: Part): boolean {
  return Boolean(part.filename && part.body?.attachmentId);
}

function decodePart(part: Part): string {
  const data = part.body?.data;
  if (!data) return "";
  const contentType = part.headers?.find((h) => h.name.toLowerCase() === "content-type")?.value ?? "";
  const charset = /charset="?([^";\s]+)"?/i.exec(contentType)?.[1] ?? "utf-8";
  const bytes = Buffer.from(data, "base64url");
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

/** The plain-text body, or the HTML body as text if there's no plain one. */
export function bodyText(payload: Part): string {
  const plain: string[] = [];
  const html: string[] = [];
  walk(payload, (p) => {
    if (isAttachment(p)) return;
    if (p.mimeType === "text/plain") plain.push(decodePart(p));
    else if (p.mimeType === "text/html") html.push(decodePart(p));
  });
  const text = plain.join("\n").trim();
  return text || html.map(htmlToText).join("\n").trim();
}

function attachmentsOf(payload: Part): EmailAttachmentInfo[] {
  const out: EmailAttachmentInfo[] = [];
  walk(payload, (p) => {
    if (!isAttachment(p)) return;
    out.push({
      attachmentId: p.body!.attachmentId!,
      filename: p.filename!,
      mimeType: (p.mimeType ?? "application/octet-stream").toLowerCase(),
      size: p.body?.size ?? 0,
    });
  });
  return out;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", pound: "£" };

/** A plain-text rendering of an HTML email body: good enough for Claude to read. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<\/t[dh]>/gi, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code: string) => {
      if (code[0] === "#") {
        const n = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : whole;
      }
      return ENTITIES[code.toLowerCase()] ?? whole;
    })
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
