import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { authenticatePhone } from "../auth/phone.js";
import { RateLimiter } from "../auth/rateLimit.js";
import type { CaptureInput } from "../capture/service.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";

/**
 * POST /voice: dictated text from the Siri Shortcut.
 *
 * Who it's from comes from the token, never from the body. Replies with
 * { summary } for the Shortcut to speak.
 */

const BodySchema = z.object({ text: z.string().trim().min(1).max(1000) });

export const VOICE_RATE_LIMIT = { requests: 20, windowMs: 60_000 };

/**
 * Every error reply carries a `summary` for the Shortcut to speak, so it
 * always has something to say. They say what kind of problem it was, never
 * the token or the words sent.
 */
export const VOICE_ERRORS = {
  badRequest: {
    error: "Invalid request",
    summary: "Sorry, that didn't come through properly. Please try again.",
  },
  empty: {
    error: "Invalid request",
    summary: "I didn't catch anything to add. Please try again.",
  },
  tooLong: {
    error: "Invalid request",
    summary: "That was too long for me. Please say it in shorter pieces.",
  },
  unauthorized: {
    error: "Unauthorized",
    summary: "Family Board didn't recognise this phone. Its Shortcut may need setting up again.",
  },
  tooMany: {
    error: "Too many requests",
    summary: "That's a lot in a short time. Please wait a minute and try again.",
  },
  failed: {
    error: "Internal error",
    summary: "Sorry, something went wrong. Please try again.",
  },
  notConfigured: {
    error: "Not configured",
    summary: "Family Board isn't set up yet, so I couldn't save that.",
  },
} as const;

export interface VoiceDeps {
  /** Maps a token to its owner's name, or null. */
  verifyToken: (token: string) => string | null;
  capture: (input: CaptureInput) => Promise<{ summary: string }>;
  limiter?: RateLimiter;
  log?: Logger;
}

/** `deps` is null when the secrets /voice needs aren't set: it then answers 503. */
export function voiceRoute(deps: VoiceDeps | null): Hono {
  const route = new Hono();

  if (!deps) {
    route.post("/", (c) => c.json(VOICE_ERRORS.notConfigured, 503));
    return route;
  }

  const log = deps.log ?? defaultLog;
  const limiter = deps.limiter ?? new RateLimiter(VOICE_RATE_LIMIT.requests, VOICE_RATE_LIMIT.windowMs);

  route.post(
    "/",
    bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json(VOICE_ERRORS.tooLong, 413) }),
    async (c) => {
      const auth = authenticatePhone(c, { verifyToken: deps.verifyToken, limiter }, VOICE_ERRORS, log, "voice");
      if (!auth.ok) return auth.response;
      const from = auth.from;

      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json(VOICE_ERRORS.badRequest, 400);
      }
      const body = BodySchema.safeParse(raw);
      if (!body.success) {
        log.warn("voice.invalid_body", { from, fields: body.error.issues.map((i) => i.path.join(".")).join(", ") });
        return c.json(errorForBody(raw), 400);
      }

      try {
        const { summary } = await deps.capture({ text: body.data.text, from, source: "siri" });
        return c.json({ summary });
      } catch (err) {
        log.error("voice.failed", { from, error: errorKind(err) });
        return c.json(VOICE_ERRORS.failed, 500);
      }
    },
  );

  return route;
}

/** The most helpful thing to say about a body that failed validation. */
function errorForBody(raw: unknown) {
  const text = typeof raw === "object" && raw !== null ? (raw as { text?: unknown }).text : undefined;
  if (typeof text !== "string") return VOICE_ERRORS.badRequest;
  if (text.trim() === "") return VOICE_ERRORS.empty;
  if (text.trim().length > 1000) return VOICE_ERRORS.tooLong;
  return VOICE_ERRORS.badRequest;
}
