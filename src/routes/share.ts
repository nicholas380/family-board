import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { authenticatePhone } from "../auth/phone.js";
import { RateLimiter } from "../auth/rateLimit.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";
import type { ShareInput } from "../share/service.js";
import { sizeBucket, sniff } from "../share/sniff.js";
import { VOICE_ERRORS, VOICE_RATE_LIMIT } from "./voice.js";

/**
 * POST /share: a screenshot, photo or PDF from the iPhone Share menu.
 *
 * Same tokens, rate limit and 503 as /voice. The body is multipart/form-data
 * with `file` (required) and `note` (optional). The file's type is decided
 * from its bytes. Every reply has a `summary` for the Shortcut to show.
 */

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_NOTE_CHARS = 500;

export const SHARE_ERRORS = {
  unauthorized: VOICE_ERRORS.unauthorized,
  tooMany: VOICE_ERRORS.tooMany,
  notConfigured: VOICE_ERRORS.notConfigured,
  failed: VOICE_ERRORS.failed,
  noFile: { error: "Invalid request", summary: "I didn't get a file. Please share a screenshot, photo or PDF." },
  wrongType: { error: "Unsupported file", summary: "I can only read PDFs, and JPEG, PNG or WebP images." },
  heic: { error: "Unsupported file", summary: "That photo is in HEIC format. Please share it as a JPEG." },
  tooLarge: { error: "File too large", summary: "That file is too big. I can read files up to 10 MB." },
  noteTooLong: { error: "Invalid request", summary: "That note was too long. Please keep it under 500 characters." },
} as const;

export interface ShareDeps {
  verifyToken: (token: string) => string | null;
  share: (input: ShareInput) => Promise<{ summary: string }>;
  /** Shared with /voice, so the limit is per phone across both. */
  limiter?: RateLimiter;
  log?: Logger;
}

type ShareEnv = { Variables: { from: string } };

export function shareRoute(deps: ShareDeps | null): Hono<ShareEnv> {
  const route = new Hono<ShareEnv>();

  if (!deps) {
    route.post("/", (c) => c.json(SHARE_ERRORS.notConfigured, 503));
    return route;
  }

  const log = deps.log ?? defaultLog;
  const limiter = deps.limiter ?? new RateLimiter(VOICE_RATE_LIMIT.requests, VOICE_RATE_LIMIT.windowMs);

  route.post(
    "/",
    // Check who it's from before reading a possibly large body.
    async (c, next) => {
      const auth = authenticatePhone(c, { verifyToken: deps.verifyToken, limiter }, SHARE_ERRORS, log, "share");
      if (!auth.ok) return auth.response;
      c.set("from", auth.from);
      await next();
    },
    // Room for the multipart wrapping and the note around a 10 MB file.
    bodyLimit({ maxSize: MAX_FILE_BYTES + 64 * 1024, onError: (c) => c.json(SHARE_ERRORS.tooLarge, 413) }),
    async (c) => {
      const from = c.get("from");

      let form: Record<string, string | File | (string | File)[]>;
      try {
        if (!(c.req.header("Content-Type") ?? "").toLowerCase().startsWith("multipart/form-data")) throw new Error("not multipart");
        form = await c.req.parseBody({ all: true });
      } catch {
        log.warn("share.invalid_body", { from });
        return c.json(SHARE_ERRORS.noFile, 400);
      }

      const file = form.file;
      if (!(file instanceof File) || file.size === 0) {
        log.warn("share.invalid_body", { from, reason: Array.isArray(file) ? "several-files" : "no-file" });
        return c.json(SHARE_ERRORS.noFile, 400);
      }
      if (file.size > MAX_FILE_BYTES) {
        log.warn("share.rejected", { from, reason: "too-large" });
        return c.json(SHARE_ERRORS.tooLarge, 413);
      }

      const rawNote = form.note;
      if (rawNote !== undefined && typeof rawNote !== "string") return c.json(SHARE_ERRORS.noteTooLong, 400);
      const note = rawNote?.trim() || null;
      if (note && note.length > MAX_NOTE_CHARS) {
        log.warn("share.rejected", { from, reason: "note-too-long" });
        return c.json(SHARE_ERRORS.noteTooLong, 400);
      }

      const bytes = new Uint8Array(await file.arrayBuffer());
      const kind = sniff(bytes);
      if (!kind.ok) {
        // The declared type is only logged as matching or not; the file name never is.
        log.warn("share.rejected", { from, reason: kind.reason, size: sizeBucket(bytes.byteLength) });
        return c.json(kind.reason === "heic" ? SHARE_ERRORS.heic : SHARE_ERRORS.wrongType, 415);
      }
      if (file.type && file.type !== kind.mediaType) {
        log.info("share.type_mismatch", { declaredMatches: false, actual: kind.mediaType });
      }

      try {
        return c.json(await deps.share({ kind: kind.kind, mediaType: kind.mediaType, bytes, note, from }));
      } catch (err) {
        log.error("share.failed", { from, error: errorKind(err) });
        return c.json(SHARE_ERRORS.failed, 500);
      }
    },
  );

  return route;
}
