import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { authenticatePhone } from "../auth/phone.js";
import { RateLimiter } from "../auth/rateLimit.js";
import type { CaptureInput, CaptureOutcome } from "../capture/service.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";
import { VOICE_RATE_LIMIT } from "./voice.js";

/**
 * POST /chat: a long "brain dump" from a chat assistant (#183), sent by the
 * Family Board Custom GPT's Action (docs/chatgpt-action.yaml).
 *
 * Same tokens (VOICE_TOKENS), rate limit and 503 as /voice: who it's from
 * comes from the token, never the body. The words go through the same
 * capture as Siri and Alexa, with source "chat". ChatGPT gives an Action
 * 45 seconds, so a capture Claude hasn't finished in time is handed off to
 * the background (capture/service.ts) and the reply says so.
 *
 * Replies with `summary` for the GPT to read back word for word, `status`,
 * and `items`: what was saved, so it can confirm item by item. Never the
 * items' IDs: nothing about Todoist or Google goes to OpenAI.
 */

export const CHAT_MAX_CHARS = 10_000;

const BodySchema = z.object({ text: z.string().trim().min(1).max(CHAT_MAX_CHARS) });

/** Every error reply has a `summary` for the GPT to pass on. They never repeat the token or the words sent. */
export const CHAT_ERRORS = {
  badRequest: {
    error: "Invalid request",
    summary: "Sorry, that didn't come through properly. Please try again.",
  },
  empty: {
    error: "Invalid request",
    summary: "There was nothing to add. Please send the text again.",
  },
  tooLong: {
    error: "Invalid request",
    summary: `That's too long for one go. Please send it in pieces of up to ${CHAT_MAX_CHARS.toLocaleString("en-GB")} characters.`,
  },
  unauthorized: {
    error: "Unauthorized",
    summary: "Family Board didn't recognise this GPT's token. Its Action may need setting up again.",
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

/**
 * - saved: something was saved (`items`).
 * - still-sorting: finishing in the background; the Inbox will show it.
 * - not-saved: nothing could be saved; `summary` says what to do.
 */
export type ChatStatus = "saved" | "still-sorting" | "not-saved";

/** One saved item, as the GPT reads it back. */
export interface ChatItem {
  title: string;
  type: "task" | "event";
  /** A task's project (Admin, Home, Kids or Shopping), or "Calendar". */
  where: string;
  /** YYYY-MM-DD: a task's due date or an event's day. Null if none. */
  date: string | null;
  /** True when it's Proposed: a guess someone should check on the board. */
  needsChecking: boolean;
}

export interface ChatDeps {
  /** Maps a token to its owner's name, or null. */
  verifyToken: (token: string) => string | null;
  capture: (input: CaptureInput) => Promise<CaptureOutcome>;
  /** Shared with /voice and /share, so the limit is per person across all three. */
  limiter?: RateLimiter;
  log?: Logger;
}

/** `deps` is null when the secrets /chat needs aren't set: it then answers 503. */
export function chatRoute(deps: ChatDeps | null): Hono {
  const route = new Hono();

  if (!deps) {
    route.post("/", (c) => c.json(CHAT_ERRORS.notConfigured, 503));
    return route;
  }

  const log = deps.log ?? defaultLog;
  const limiter = deps.limiter ?? new RateLimiter(VOICE_RATE_LIMIT.requests, VOICE_RATE_LIMIT.windowMs);

  route.post(
    "/",
    // 10,000 characters of JSON-escaped text, with room for non-Latin characters.
    bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json(CHAT_ERRORS.tooLong, 413) }),
    async (c) => {
      const auth = authenticatePhone(c, { verifyToken: deps.verifyToken, limiter }, CHAT_ERRORS, log, "chat");
      if (!auth.ok) return auth.response;
      const from = auth.from;

      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json(CHAT_ERRORS.badRequest, 400);
      }
      const body = BodySchema.safeParse(raw);
      if (!body.success) {
        log.warn("chat.invalid_body", { from, fields: body.error.issues.map((i) => i.path.join(".")).join(", ") });
        return c.json(errorForBody(raw), 400);
      }

      try {
        const outcome = await deps.capture({ text: body.data.text, from, source: "chat" });
        return c.json(chatReply(outcome));
      } catch (err) {
        log.error("chat.failed", { from, error: errorKind(err) });
        return c.json(CHAT_ERRORS.failed, 500);
      }
    },
  );

  return route;
}

/** The reply for a finished (or handed-off) capture. */
export function chatReply(outcome: CaptureOutcome): { summary: string; status: ChatStatus; items: ChatItem[] } {
  const items = (outcome.saved ?? []).map(
    (s): ChatItem => ({
      title: s.title,
      type: s.kind,
      where: s.kind === "event" ? "Calendar" : s.where,
      date: s.date,
      needsChecking: s.check,
    }),
  );
  const status: ChatStatus = outcome.handedOff ? "still-sorting" : items.length > 0 ? "saved" : "not-saved";
  return { summary: outcome.summary, status, items };
}

/** The most helpful thing to say about a body that failed validation. */
function errorForBody(raw: unknown) {
  const text = typeof raw === "object" && raw !== null ? (raw as { text?: unknown }).text : undefined;
  if (typeof text !== "string") return CHAT_ERRORS.badRequest;
  if (text.trim() === "") return CHAT_ERRORS.empty;
  if (text.trim().length > CHAT_MAX_CHARS) return CHAT_ERRORS.tooLong;
  return CHAT_ERRORS.badRequest;
}
