import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Logger } from "../log.js";
import type { BoardState, BoardStateService } from "./state.js";
import { verifyTotp } from "./totp.js";

/**
 * Who may see the board.
 *
 * - A screen pairs by typing the current code from the family's
 *   authenticator app. Each code works once, and after 5 wrong codes every
 *   login (for any screen, on any instance) is refused. The wait grows each
 *   time it happens: 15 minutes, 30, 1 hour, then 2 hours at most. It starts
 *   again from 15 minutes after a good code or a quiet day.
 * - A paired screen holds a session cookie: 32 random bytes. Only its SHA-256
 *   is stored, so the state file can't be used to impersonate a screen.
 * - Forms carry a CSRF token derived from the session ID, which only the
 *   screen holding the cookie can know.
 * - The admin page needs a fresh code every time; it hands out a grant that
 *   lasts 5 minutes, only for revoking screens from that page.
 */

export const SESSION_COOKIE = "fb_session";
export const SESSION_DAYS = 400;
/** Renew once less than this is left, so a screen in daily use never logs out. */
export const RENEW_BELOW_DAYS = 300;
export const LAST_SEEN_EVERY_MS = 60 * 60_000;
export const MAX_FAILURES = 5;
/** How long each lockout lasts, by how many have happened in a row. The last one repeats. */
export const LOCKOUT_STEPS_MS = [15 * 60_000, 30 * 60_000, 60 * 60_000, 120 * 60_000];
/** Failures older than this (the first step) don't count towards a lockout. */
export const LOCKOUT_MS = LOCKOUT_STEPS_MS[0]!;
/** With no lockout for this long after the last one ended, the next starts at 15 minutes again. */
export const LOCKOUT_FORGET_MS = 24 * 60 * 60_000;
export const ADMIN_GRANT_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const SESSION_ID = /^[A-Za-z0-9_-]{43}$/;

export function csrfTokenFor(sessionId: string): string {
  return createHash("sha256").update(`fb-csrf:${sessionId}`).digest("base64url");
}

export function csrfMatches(sessionId: string, presented: string | undefined | null): boolean {
  if (!presented) return false;
  const expected = Buffer.from(csrfTokenFor(sessionId));
  const given = Buffer.from(presented);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export type CodeFailure =
  | { ok: false; reason: "wrong" }
  /** `waitMinutes` is what's left; `started` is true only for the attempt that began this lockout. */
  | { ok: false; reason: "locked"; waitMinutes: number; started?: boolean };
export type CodeResult = { ok: true } | CodeFailure;

export interface ValidSession {
  /** The cookie value. Never logged or stored. */
  id: string;
  /** SHA-256 of the ID: the key in the state file. */
  key: string;
  name: string;
  csrf: string;
  /** True if the cookie should be sent again with a fresh Max-Age. */
  renewed: boolean;
}

export class BoardAuth {
  constructor(
    private readonly deps: {
      state: BoardStateService;
      totpKey: Uint8Array;
      log: Logger;
      now?: () => Date;
    },
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Is everyone locked out right now? */
  async isLocked(): Promise<boolean> {
    const s = await this.deps.state.read();
    return lockedNow(s, this.now());
  }

  /**
   * Checks a code inside a state update, so "already used" and the failure
   * count are right even with two instances. Logs the outcome.
   */
  private checkCode(s: BoardState, code: string): CodeResult {
    const now = this.now();
    if (lockedNow(s, now)) return { ok: false, reason: "locked", waitMinutes: waitMinutes(s, now) };
    // Old failures don't count towards a lockout.
    if (s.failures.lastAt && Date.parse(s.failures.lastAt) + LOCKOUT_MS < now.getTime()) {
      s.failures = { ...s.failures, count: 0, lastAt: null };
    }
    // A long quiet spell since the last lockout ended starts the waits over.
    if (s.failures.lockedUntil && Date.parse(s.failures.lockedUntil) + LOCKOUT_FORGET_MS < now.getTime()) {
      s.failures = { ...s.failures, level: 0 };
    }
    const step = verifyTotp(this.deps.totpKey, code, now);
    if (step === null || step <= s.lastUsedStep) {
      const count = s.failures.count + 1;
      if (count >= MAX_FAILURES) {
        const level = s.failures.level;
        const ms = LOCKOUT_STEPS_MS[Math.min(level, LOCKOUT_STEPS_MS.length - 1)]!;
        s.failures = { count: 0, lastAt: null, lockedUntil: new Date(now.getTime() + ms).toISOString(), level: level + 1 };
        return { ok: false, reason: "locked", waitMinutes: Math.ceil(ms / 60_000), started: true };
      }
      s.failures = { ...s.failures, count, lastAt: now.toISOString() };
      return { ok: false, reason: "wrong" };
    }
    s.lastUsedStep = step;
    s.failures = { count: 0, lastAt: null, lockedUntil: null, level: 0 };
    return { ok: true };
  }

  private logFailure(result: CodeResult, s: BoardState) {
    if (result.ok) return;
    if (result.reason === "locked") {
      // ERROR (so an alert can fire) only when a lockout begins, not for each refused try during it.
      if (result.started) this.deps.log.error("board.locked", { waitMinutes: result.waitMinutes, lockouts: s.failures.level });
      else this.deps.log.warn("board.locked_refused", {});
    } else this.deps.log.warn("board.login_failed", { count: s.failures.count });
  }

  /**
   * Checks a code exactly as pairing does (one use per code, the shared
   * lockout) and, if it's right, runs `onOk` in the same state update. For
   * signing in ChatGPT or Claude (#190).
   */
  async withCode<R>(code: string, onOk: (s: BoardState) => R): Promise<{ ok: true; value: R } | CodeFailure> {
    let after: BoardState | null = null;
    const result = await this.deps.state.update((s): { ok: true; value: R } | CodeFailure => {
      const r = this.checkCode(s, code);
      after = s;
      return r.ok ? { ok: true, value: onOk(s) } : r;
    });
    if (!result.ok) this.logFailure(result, after!);
    return result;
  }

  /** Pairs a screen. Returns the new session ID for the cookie. */
  async login(code: string, screenName: string): Promise<{ ok: true; sessionId: string } | CodeFailure> {
    const sessionId = token();
    let failures: BoardState | null = null;
    let firstWithName = false;
    const result = await this.deps.state.update((s) => {
      const r = this.checkCode(s, code);
      failures = s;
      if (r.ok) {
        const now = this.now();
        firstWithName = !Object.values(s.sessions).some((x) => x.name === screenName);
        s.sessions[sha256(sessionId)] = {
          name: screenName,
          createdAt: now.toISOString(),
          lastSeenAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + SESSION_DAYS * DAY_MS).toISOString(),
        };
      }
      return r;
    });
    if (!result.ok) {
      this.logFailure(result, failures!);
      return result;
    }
    this.deps.log.info("board.login_ok", { screen: screenName });
    // ERROR so an alert fires whenever a screen is added; `newName` is false when it re-pairs under a name already in use.
    this.deps.log.error("board.screen_paired", { screen: screenName, newName: firstWithName });
    return { ok: true, sessionId };
  }

  /**
   * The session for a cookie, or null. Updates "last seen" at most hourly,
   * and renews the expiry once it's under 300 days away.
   */
  async session(cookie: string | undefined): Promise<ValidSession | null> {
    if (!cookie || !SESSION_ID.test(cookie)) return null;
    const key = sha256(cookie);
    const now = this.now();
    const current = (await this.deps.state.read()).sessions[key];
    if (!current || Date.parse(current.expiresAt) <= now.getTime()) return null;

    const stale = Date.parse(current.lastSeenAt) + LAST_SEEN_EVERY_MS <= now.getTime();
    const renew = Date.parse(current.expiresAt) - now.getTime() < RENEW_BELOW_DAYS * DAY_MS;
    let name = current.name;
    if (stale || renew) {
      const still = await this.deps.state.update((s) => {
        const sess = s.sessions[key];
        if (!sess) return null; // revoked in the meantime
        sess.lastSeenAt = now.toISOString();
        if (renew) sess.expiresAt = new Date(now.getTime() + SESSION_DAYS * DAY_MS).toISOString();
        return sess;
      });
      if (!still) return null;
      name = still.name;
    }
    return { id: cookie, key, name, csrf: csrfTokenFor(cookie), renewed: renew };
  }

  /** A fresh code for the admin page. Returns a 5-minute grant for revoking. */
  async admin(code: string, session: ValidSession): Promise<{ ok: true; grant: string } | CodeFailure> {
    const grant = token();
    let after: BoardState | null = null;
    const result = await this.deps.state.update((s) => {
      const r = this.checkCode(s, code);
      after = s;
      if (r.ok) {
        s.adminGrants[sha256(grant)] = {
          expiresAt: new Date(this.now().getTime() + ADMIN_GRANT_MS).toISOString(),
          session: session.key,
        };
      }
      return r;
    });
    if (!result.ok) {
      this.logFailure(result, after!);
      return result;
    }
    this.deps.log.info("board.admin_ok", { screen: session.name });
    return { ok: true, grant };
  }

  async listScreens(grant: string, session: ValidSession) {
    const s = await this.deps.state.read();
    if (!grantValid(s, grant, session, this.now())) return null;
    return Object.entries(s.sessions)
      .map(([key, v]) => ({ key, ...v, isThisScreen: key === session.key }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** The connected assistants (ChatGPT, Claude; #190), for the admin page. Their `target` is what revoke() takes. */
  async listConnections(grant: string, session: ValidSession) {
    const s = await this.deps.state.read();
    if (!grantValid(s, grant, session, this.now())) return null;
    return Object.entries(s.oauthGrants)
      .map(([id, g]) => ({ target: `${CONNECTION_PREFIX}${id}`, name: g.name, app: g.app, createdAt: g.createdAt, lastSeenAt: g.lastSeenAt }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /** Revokes a screen, or a connected assistant ("chatgpt:ID"), at once. Needs a grant from the admin page. */
  async revoke(grant: string, session: ValidSession, target: string): Promise<"revoked" | "no-grant" | "not-found"> {
    if (target.startsWith(CONNECTION_PREFIX)) return this.revokeConnection(grant, session, target.slice(CONNECTION_PREFIX.length));
    const result = await this.deps.state.update((s) => {
      if (!grantValid(s, grant, session, this.now())) return { outcome: "no-grant" as const };
      const victim = s.sessions[target];
      if (!victim) return { outcome: "not-found" as const };
      delete s.sessions[target];
      return { outcome: "revoked" as const, name: victim.name };
    });
    if (result.outcome === "revoked") this.deps.log.info("board.revoked", { screen: result.name, by: session.name });
    else this.deps.log.warn("board.revoke_refused", { reason: result.outcome, by: session.name });
    return result.outcome;
  }

  private async revokeConnection(grant: string, session: ValidSession, id: string): Promise<"revoked" | "no-grant" | "not-found"> {
    const result = await this.deps.state.update((s) => {
      if (!grantValid(s, grant, session, this.now())) return { outcome: "no-grant" as const };
      const victim = s.oauthGrants[id];
      if (!victim) return { outcome: "not-found" as const };
      delete s.oauthGrants[id];
      return { outcome: "revoked" as const, name: victim.name, app: victim.app };
    });
    if (result.outcome === "revoked") this.deps.log.info("oauth.revoked", { name: result.name, app: result.app, by: session.name });
    else this.deps.log.warn("board.revoke_refused", { reason: result.outcome, by: session.name });
    return result.outcome;
  }
}

/** Marks a connected assistant, not a screen, in revoke()'s target. Kept as "chatgpt:" so old forms still work. */
export const CONNECTION_PREFIX = "chatgpt:";

function waitMinutes(s: BoardState, now: Date): number {
  return Math.max(1, Math.ceil((Date.parse(s.failures.lockedUntil!) - now.getTime()) / 60_000));
}

function lockedNow(s: BoardState, now: Date): boolean {
  return s.failures.lockedUntil !== null && Date.parse(s.failures.lockedUntil) > now.getTime();
}

function grantValid(s: BoardState, grant: string, session: ValidSession, now: Date): boolean {
  if (!grant) return false;
  const g = s.adminGrants[sha256(grant)];
  return Boolean(g && g.session === session.key && Date.parse(g.expiresAt) > now.getTime());
}
