import type { Context } from "hono";
import type { Logger } from "../log.js";
import type { RateLimiter } from "./rateLimit.js";
import { bearerToken } from "./voiceTokens.js";

/**
 * Who a request from a family phone is from: the bearer token (VOICE_TOKENS)
 * names them, and the per-phone rate limit applies. Shared by /voice and
 * /share so both check exactly the same way.
 */

export interface PhoneAuth {
  verifyToken: (token: string) => string | null;
  limiter: RateLimiter;
}

export interface PhoneAuthReplies {
  unauthorized: { error: string; summary: string };
  tooMany: { error: string; summary: string };
}

export function authenticatePhone(
  c: Context,
  auth: PhoneAuth,
  replies: PhoneAuthReplies,
  log: Logger,
  route: string,
): { ok: true; from: string } | { ok: false; response: Response } {
  const token = bearerToken(c.req.header("Authorization"));
  const from = token ? auth.verifyToken(token) : null;
  if (!from) {
    log.warn(`${route}.unauthorized`, { hadToken: token !== null });
    return { ok: false, response: c.json(replies.unauthorized, 401) };
  }
  const wait = auth.limiter.hit(from);
  if (wait > 0) {
    log.warn(`${route}.rate_limited`, { from });
    c.header("Retry-After", String(wait));
    return { ok: false, response: c.json(replies.tooMany, 429) };
  }
  return { ok: true, from };
}
