import { createHash, randomBytes } from "node:crypto";
import type { BoardAuth, CodeFailure } from "../board/auth.js";
import type { BoardState, BoardStateService } from "../board/state.js";
import type { ChatApp } from "../domain/types.js";
import type { Logger } from "../log.js";

/**
 * Family Board's own small OAuth 2.1 authorisation server, so a ChatGPT
 * plugin or a Claude custom connector (both custom MCP servers) can add to
 * the board as the person who signed it in (#190). Both take OAuth or
 * nothing: no API keys.
 *
 * - Only ChatGPT and Claude can be clients: their Client ID Metadata
 *   Document URL as `client_id`, with a redirect URI on their own site
 *   (chatgpt.com, or claude.ai / claude.com). No open registration.
 * - Authorization code with PKCE S256 only. Codes last 5 minutes and work once.
 * - Signing in is the board's own check: the current code from the family
 *   authenticator app, one use per code, the shared lockout (BoardAuth).
 * - Tokens are random and opaque. Only their SHA-256 is kept, in the board's
 *   state file, like screen sessions. Access tokens last an hour; refresh
 *   tokens last 400 days and change every time they're used.
 * - A connection can be revoked from the board's admin page.
 */

export const SCOPE = "capture";
export const CODE_MS = 5 * 60_000;
export const ACCESS_MS = 60 * 60_000;
export const REFRESH_DAYS = 400;
const DAY_MS = 86_400_000;

/**
 * The clients that may sign in, and which assistant each is. A client ID
 * only counts with a redirect URI on the same assistant's site: the
 * redirect is what keeps a code from going anywhere else.
 * - ChatGPT: its Client ID Metadata Documents (the stable one, and
 *   per-connection ones), and its redirects (the same).
 * - Claude: Anthropic doesn't document its hosted CIMD URL, so any path on
 *   claude.ai or claude.com (no "..", query or fragment), with Claude's one
 *   redirect, on claude.ai or, as Anthropic says it may move, claude.com.
 */
const CLIENTS: { app: ChatApp; clientId: RegExp; redirect: RegExp }[] = [
  {
    app: "ChatGPT",
    clientId: /^https:\/\/chatgpt\.com\/oauth\/(?:[A-Za-z0-9_-]{1,128}\/)?client\.json$/,
    redirect: /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]{1,128})$/,
  },
  {
    app: "Claude",
    clientId: /^https:\/\/claude\.(?:ai|com)\/(?!.*\.\.)[A-Za-z0-9_\-./]{1,200}$/,
    redirect: /^https:\/\/claude\.(?:ai|com)\/api\/mcp\/auth_callback$/,
  },
];
/** RFC 7636: 43 to 128 unreserved characters. A S256 challenge is 43 base64url characters. */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** Which assistant a client is, or null if it may not sign in. */
export function clientApp(clientId: string, redirectUri: string): ChatApp | null {
  return CLIENTS.find((c) => c.clientId.test(clientId) && c.redirect.test(redirectUri))?.app ?? null;
}

const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");
const randomToken = () => randomBytes(32).toString("base64url");

/** What an authorisation request asks for, once checked. */
export interface AuthorizeRequest {
  app: ChatApp;
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string | null;
}

/**
 * Checks an authorisation request's parameters.
 * - `badClient`: never redirect; show an error page (the redirect URI isn't trusted).
 * - otherwise an OAuth error to send back to ChatGPT's redirect URI.
 */
export function checkAuthorizeRequest(
  q: Record<string, string | undefined>,
  resource: string,
):
  | { ok: true; request: AuthorizeRequest }
  | { ok: false; badClient: true }
  | { ok: false; badClient: false; error: string; request: AuthorizeRequest } {
  const clientId = q.client_id ?? "";
  const redirectUri = q.redirect_uri ?? "";
  const app = clientApp(clientId, redirectUri);
  if (!app) return { ok: false, badClient: true };
  const state = q.state && q.state.length <= 1024 ? q.state : null;
  const request: AuthorizeRequest = { app, clientId, redirectUri, challenge: q.code_challenge ?? "", state };
  if (q.response_type !== "code") return { ok: false, badClient: false, error: "unsupported_response_type", request };
  if (q.code_challenge_method !== "S256" || !CHALLENGE.test(request.challenge)) return { ok: false, badClient: false, error: "invalid_request", request };
  if (q.resource !== undefined && !sameResource(q.resource, resource)) return { ok: false, badClient: false, error: "invalid_target", request };
  if (q.scope !== undefined && !q.scope.split(" ").every((s) => s === "" || s === SCOPE)) return { ok: false, badClient: false, error: "invalid_scope", request };
  return { ok: true, request };
}

/** The resource indicator ChatGPT sends: our MCP URL, with or without a trailing slash. */
export function sameResource(given: string, resource: string): boolean {
  return given.replace(/\/$/, "") === resource.replace(/\/$/, "");
}

export interface Tokens {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

export type TokenError = "invalid_request" | "invalid_grant" | "invalid_client" | "unsupported_grant_type" | "invalid_target";

export class OAuthService {
  constructor(
    private readonly deps: {
      auth: BoardAuth;
      state: BoardStateService;
      /** The names a person can sign in as (VOICE_TOKENS' names). */
      people: string[];
      /** The MCP endpoint's URL: the resource tokens are for. */
      resource: string;
      log: Logger;
      now?: () => Date;
    },
  ) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  get people(): string[] {
    return this.deps.people;
  }

  /**
   * Signs a person in: checks the authenticator code, then issues a
   * single-use authorisation code for ChatGPT.
   */
  async approve(
    request: AuthorizeRequest,
    name: string,
    code: string,
  ): Promise<{ ok: true; code: string } | CodeFailure | { ok: false; reason: "unknown-person" }> {
    if (!this.deps.people.includes(name)) return { ok: false, reason: "unknown-person" };
    const authCode = randomToken();
    const result = await this.deps.auth.withCode(code, (s) => {
      s.oauthCodes[sha256hex(authCode)] = {
        name,
        app: request.app,
        clientId: request.clientId,
        redirectUri: request.redirectUri,
        challenge: request.challenge,
        expiresAt: new Date(this.now().getTime() + CODE_MS).toISOString(),
      };
    });
    if (!result.ok) return result;
    this.deps.log.info("oauth.signed_in", { name, app: request.app });
    return { ok: true, code: authCode };
  }

  /** The token endpoint: an authorisation code or a refresh token in, fresh tokens out. */
  async token(form: Record<string, string | undefined>): Promise<{ ok: true; tokens: Tokens } | { ok: false; error: TokenError }> {
    if (form.resource !== undefined && !sameResource(form.resource, this.deps.resource)) return { ok: false, error: "invalid_target" };
    if (form.grant_type === "authorization_code") return this.exchange(form);
    if (form.grant_type === "refresh_token") return this.refresh(form);
    return { ok: false, error: "unsupported_grant_type" };
  }

  private async exchange(form: Record<string, string | undefined>): Promise<{ ok: true; tokens: Tokens } | { ok: false; error: TokenError }> {
    const { code, code_verifier: verifier, client_id: clientId, redirect_uri: redirectUri } = form;
    if (!code || !verifier || !clientId || !redirectUri || code.length > 256 || !VERIFIER.test(verifier)) {
      return { ok: false, error: "invalid_request" };
    }
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const now = this.now();
    const tokens = this.newTokens();
    const result = await this.deps.state.update((s): { ok: true; name: string; app: ChatApp } | { ok: false; error: TokenError } => {
      const key = sha256hex(code);
      const issued = s.oauthCodes[key];
      if (!issued) return { ok: false, error: "invalid_grant" };
      delete s.oauthCodes[key]; // Used once, whatever happens next.
      if (Date.parse(issued.expiresAt) <= now.getTime()) return { ok: false, error: "invalid_grant" };
      if (issued.clientId !== clientId || issued.redirectUri !== redirectUri || issued.challenge !== challenge) {
        return { ok: false, error: "invalid_grant" };
      }
      s.oauthGrants[randomToken()] = {
        name: issued.name,
        app: issued.app,
        clientId,
        createdAt: now.toISOString(),
        lastSeenAt: now.toISOString(),
        ...this.hashes(tokens, now),
      };
      return { ok: true, name: issued.name, app: issued.app };
    });
    if (!result.ok) {
      this.deps.log.warn("oauth.token_refused", { grant: "authorization_code", error: result.error });
      return result;
    }
    this.deps.log.info("oauth.connected", { name: result.name, app: result.app });
    return { ok: true, tokens };
  }

  private async refresh(form: Record<string, string | undefined>): Promise<{ ok: true; tokens: Tokens } | { ok: false; error: TokenError }> {
    const presented = form.refresh_token;
    if (!presented || presented.length > 256) return { ok: false, error: "invalid_request" };
    const hash = sha256hex(presented);
    const now = this.now();
    const tokens = this.newTokens();
    const result = await this.deps.state.update((s): { ok: true; name: string } | { ok: false; error: TokenError } => {
      const found = findGrant(s, (g) => g.refreshHash === hash);
      if (!found || Date.parse(found.grant.refreshExpiresAt) <= now.getTime()) return { ok: false, error: "invalid_grant" };
      if (form.client_id !== undefined && form.client_id !== found.grant.clientId) return { ok: false, error: "invalid_grant" };
      s.oauthGrants[found.id] = { ...found.grant, lastSeenAt: now.toISOString(), ...this.hashes(tokens, now) };
      return { ok: true, name: found.grant.name };
    });
    if (!result.ok) {
      this.deps.log.warn("oauth.token_refused", { grant: "refresh_token", error: result.error });
      return result;
    }
    return { ok: true, tokens };
  }

  /** Who an access token belongs to, and which assistant holds it, or null if it's unknown, expired or revoked. */
  async verifyAccess(token: string): Promise<{ name: string; app: ChatApp } | null> {
    if (!token || token.length > 256) return null;
    const hash = sha256hex(token);
    const found = findGrant(await this.deps.state.read(), (g) => g.accessHash === hash);
    if (!found || Date.parse(found.grant.accessExpiresAt) <= this.now().getTime()) return null;
    return { name: found.grant.name, app: found.grant.app };
  }

  private newTokens(): Tokens {
    return {
      access_token: randomToken(),
      token_type: "Bearer",
      expires_in: ACCESS_MS / 1000,
      refresh_token: randomToken(),
      scope: SCOPE,
    };
  }

  private hashes(tokens: Tokens, now: Date) {
    return {
      accessHash: sha256hex(tokens.access_token),
      accessExpiresAt: new Date(now.getTime() + ACCESS_MS).toISOString(),
      refreshHash: sha256hex(tokens.refresh_token),
      refreshExpiresAt: new Date(now.getTime() + REFRESH_DAYS * DAY_MS).toISOString(),
    };
  }
}

function findGrant(s: BoardState, match: (g: BoardState["oauthGrants"][string]) => boolean) {
  for (const [id, grant] of Object.entries(s.oauthGrants)) if (match(grant)) return { id, grant };
  return null;
}
