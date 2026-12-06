import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { ACCESS_MS, OAuthService } from "../src/auth/oauth.js";
import { RateLimiter } from "../src/auth/rateLimit.js";
import { BoardAuth, CONNECTION_PREFIX } from "../src/board/auth.js";
import { BoardStateSchema, BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, STEP_SECONDS, totp } from "../src/board/totp.js";
import type { CaptureInput, CaptureOutcome } from "../src/capture/service.js";
import { memoryLogger } from "../src/log.js";
import { CHAT_ERRORS, CHAT_MAX_CHARS } from "../src/routes/chat.js";
import { INSTRUCTIONS, TOOL_NAME } from "../src/routes/mcp.js";
import { mcpResource, resourceMetadataUrl } from "../src/routes/oauth.js";

const BASE = "https://family-board.example.run.app";
const CLIENT_ID = "https://chatgpt.com/oauth/client.json";
const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const CLAUDE = { client_id: "https://claude.ai/oauth/claude-client-metadata", redirect_uri: "https://claude.ai/api/mcp/auth_callback" };
const KEY = base32Decode(newSecret())!;
const START = new Date("2026-11-27T08:00:10Z");

const SAVED: CaptureOutcome = {
  summary: "Added Milk to Shopping, and Swimming to the calendar for Saturday.",
  saved: [
    { kind: "task", id: "t1", title: "Milk", where: "Shopping", date: null, check: false },
    { kind: "event", id: "e1", title: "Swimming", where: "calendar", date: "2026-11-28", check: true },
  ],
};

class FakeStateObject implements VersionedStore<BoardState> {
  value: BoardState = emptyBoardState();
  generation = 1;
  async load() {
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: BoardState, generation: string) {
    if (generation !== String(this.generation)) return null;
    this.value = structuredClone(value);
    this.generation++;
    return String(this.generation);
  }
}

const verifier = "a-pkce-code-verifier-that-is-long-enough-0123456789";
const challengeFor = (v: string) => createHash("sha256").update(v).digest("base64url");

function setup(options: { limiter?: RateLimiter; outcome?: CaptureOutcome; captureFails?: boolean } = {}) {
  const clock = { now: START };
  const now = () => clock.now;
  const store = new FakeStateObject();
  const log = memoryLogger();
  const state = new BoardStateService(store, now);
  const auth = new BoardAuth({ state, totpKey: KEY, log, now });
  const oauth = new OAuthService({ auth, state, people: ["Sam", "Alex"], resource: mcpResource(BASE), log, now });
  const calls: CaptureInput[] = [];
  const app = createApp({
    oauth: { oauth, baseUrl: BASE, log },
    mcp: {
      verifyAccess: (t) => oauth.verifyAccess(t),
      capture: async (input) => {
        if (options.captureFails) throw new Error(`Todoist exploded on: ${input.text}`);
        calls.push(input);
        return options.outcome ?? SAVED;
      },
      resourceMetadataUrl: resourceMetadataUrl(BASE),
      limiter: options.limiter,
      log,
    },
  });

  /** The next unused authenticator code: moves the clock on a step each time. */
  const code = () => {
    clock.now = new Date(clock.now.getTime() + STEP_SECONDS * 1000);
    return totp(KEY, clock.now);
  };

  const authorizeQuery = (over: Record<string, string> = {}) =>
    new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      code_challenge: challengeFor(verifier),
      code_challenge_method: "S256",
      state: "xyz",
      resource: `${BASE}/mcp`,
      scope: "capture",
      ...over,
    });

  const signIn = (fields: Record<string, string>, over: Record<string, string> = {}) =>
    app.request("/oauth/authorize", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...Object.fromEntries(authorizeQuery(over)), action: "connect", ...fields }).toString(),
    });

  const token = (fields: Record<string, string>) =>
    app.request("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });

  /** Signs in as `name` and swaps the code for tokens. */
  const connect = async (name = "Alex", client: { client_id: string; redirect_uri: string } = { client_id: CLIENT_ID, redirect_uri: REDIRECT }) => {
    const res = await signIn({ name, code: code() }, client);
    expect(res.status).toBe(302);
    const authCode = new URL(res.headers.get("Location")!).searchParams.get("code")!;
    const t = await token({ grant_type: "authorization_code", code: authCode, code_verifier: verifier, ...client, resource: `${BASE}/mcp` });
    expect(t.status).toBe(200);
    return (await t.json()) as { access_token: string; refresh_token: string; expires_in: number; token_type: string };
  };

  let nextId = 1;
  const rpc = (accessToken: string | null, method: string, params?: unknown, headers: Record<string, string> = {}) =>
    app.request("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, ...(params === undefined ? {} : { params }) }),
    });

  const addText = (accessToken: string, text: unknown) => rpc(accessToken, "tools/call", { name: TOOL_NAME, arguments: { text } });

  return { app, clock, store, state, auth, log, calls, code, authorizeQuery, signIn, token, connect, rpc, addText };
}

describe("OAuth discovery (#190)", () => {
  it("publishes the protected resource and authorisation server metadata ChatGPT reads", async () => {
    const { app } = setup();
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      expect(await (await app.request(path)).json()).toEqual({
        resource: `${BASE}/mcp`,
        authorization_servers: [BASE],
        scopes_supported: ["capture"],
        bearer_methods_supported: ["header"],
        resource_name: "Family Board",
      });
    }
    const as = (await (await app.request("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
    expect(as).toMatchObject({
      issuer: BASE,
      authorization_endpoint: `${BASE}/oauth/authorize`,
      token_endpoint: `${BASE}/oauth/token`,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    expect(as).not.toHaveProperty("registration_endpoint");
  });

  it("answers /mcp without a token with a 401 that says where to sign in", async () => {
    const { rpc } = setup();
    const res = await rpc(null, "initialize", { protocolVersion: "2025-11-25" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe(
      `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp", scope="capture"`,
    );
    expect((await rpc("not-a-real-token", "tools/list")).status).toBe(401);
  });
});

describe("Signing in (/oauth/authorize)", () => {
  it("shows the sign-in page with the family's names, never framed or cached", async () => {
    const { app, authorizeQuery } = setup();
    const res = await app.request(`/oauth/authorize?${authorizeQuery()}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Connect ChatGPT");
    expect(html).toContain('value="Alex"');
    expect(html).toContain('value="Sam"');
    expect(html).toContain("can&#39;t change, delete or read anything");
    expect(res.headers.get("X-Frame-Options")).toBe("DENY");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  it("never redirects to a client or redirect URI that isn't ChatGPT's", async () => {
    const { app, authorizeQuery, signIn, code } = setup();
    for (const over of <Record<string, string>[]>[
      { client_id: "https://evil.example/client.json" },
      { redirect_uri: "https://evil.example/callback" },
      { redirect_uri: "https://chatgpt.com.evil.example/connector_platform_oauth_redirect" },
      { redirect_uri: "https://chatgpt.com/connector/oauth/abc/../../evil" },
      // Each assistant's client only with its own redirect.
      { client_id: CLAUDE.client_id },
      { redirect_uri: CLAUDE.redirect_uri },
      { client_id: "https://claude.ai.evil.example/client.json", redirect_uri: CLAUDE.redirect_uri },
      { client_id: "https://claude.ai/../evil", redirect_uri: CLAUDE.redirect_uri },
      { client_id: "https://claude.ai/oauth/client?x=1", redirect_uri: CLAUDE.redirect_uri },
      { client_id: CLAUDE.client_id, redirect_uri: "https://claude.ai/api/mcp/other" },
      { client_id: CLAUDE.client_id, redirect_uri: "http://claude.ai/api/mcp/auth_callback" },
    ]) {
      const res = await app.request(`/oauth/authorize?${authorizeQuery(over)}`);
      expect(res.status).toBe(400);
      expect(res.headers.get("Location")).toBeNull();
      const posted = await signIn({ name: "Alex", code: code() }, over);
      expect(posted.status).toBe(400);
      expect(posted.headers.get("Location")).toBeNull();
    }
  });

  it("accepts ChatGPT's per-connection client and redirect URIs", async () => {
    const { app, authorizeQuery } = setup();
    const res = await app.request(
      `/oauth/authorize?${authorizeQuery({ client_id: "https://chatgpt.com/oauth/abc_123/client.json", redirect_uri: "https://chatgpt.com/connector/oauth/abc_123" })}`,
    );
    expect(res.status).toBe(200);
  });

  it("lets Claude sign in (claude.ai, or claude.com as it may move), and says Claude on the page", async () => {
    const { app, authorizeQuery } = setup();
    for (const client of [CLAUDE, { client_id: "https://claude.com/oauth/claude-client-metadata", redirect_uri: "https://claude.com/api/mcp/auth_callback" }]) {
      const res = await app.request(`/oauth/authorize?${authorizeQuery(client)}`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("<h1>Connect Claude</h1>");
      expect(html).not.toContain("ChatGPT");
    }
  });

  it("sends other bad requests back to ChatGPT as OAuth errors", async () => {
    const { app, authorizeQuery } = setup();
    const cases: [Record<string, string>, string][] = [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "" }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ resource: "https://other.example/mcp" }, "invalid_target"],
      [{ scope: "admin" }, "invalid_scope"],
    ];
    for (const [over, error] of cases) {
      const res = await app.request(`/oauth/authorize?${authorizeQuery(over)}`);
      expect(res.status).toBe(302);
      const to = new URL(res.headers.get("Location")!);
      expect(to.origin + to.pathname).toBe(REDIRECT);
      expect(Object.fromEntries(to.searchParams)).toEqual({ error, state: "xyz", iss: BASE });
    }
  });

  it("with the right code, redirects back to ChatGPT with a code, the state and iss", async () => {
    const { signIn, code, log } = setup();
    const res = await signIn({ name: "Alex", code: code() });
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("Location")!);
    expect(to.origin + to.pathname).toBe(REDIRECT);
    expect(to.searchParams.get("state")).toBe("xyz");
    expect(to.searchParams.get("iss")).toBe(BASE);
    expect(to.searchParams.get("code")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(log.lines)).not.toContain(to.searchParams.get("code"));
  });

  it("refuses a wrong code, an unknown name, and a code used twice", async () => {
    const { signIn, code } = setup();
    expect((await signIn({ name: "Alex", code: "000000" })).status).toBe(401);
    expect((await signIn({ name: "Mallory", code: code() })).status).toBe(400);
    const once = code();
    expect((await signIn({ name: "Alex", code: once })).status).toBe(302);
    expect((await signIn({ name: "Alex", code: once })).status).toBe(401);
  });

  it("shares the board's lockout: 5 wrong codes lock everyone out for 15 minutes", async () => {
    const { signIn, code, auth } = setup();
    for (let i = 0; i < 4; i++) expect((await signIn({ name: "Alex", code: "000000" })).status).toBe(401);
    expect((await signIn({ name: "Alex", code: "000000" })).status).toBe(429);
    expect(await auth.isLocked()).toBe(true);
    expect((await signIn({ name: "Alex", code: code() })).status).toBe(429);
  });

  it("Cancel sends access_denied back to ChatGPT", async () => {
    const { signIn } = setup();
    const res = await signIn({ action: "cancel" });
    expect(res.status).toBe(302);
    expect(new URL(res.headers.get("Location")!).searchParams.get("error")).toBe("access_denied");
  });
});

describe("Tokens (/oauth/token)", () => {
  it("swaps a code and the PKCE verifier for tokens, stored only as hashes", async () => {
    const { connect, store } = setup();
    const t = await connect();
    expect(t.token_type).toBe("Bearer");
    expect(t.expires_in).toBe(ACCESS_MS / 1000);
    const saved = JSON.stringify(store.value);
    expect(saved).not.toContain(t.access_token);
    expect(saved).not.toContain(t.refresh_token);
    expect(Object.values(store.value.oauthGrants)).toEqual([expect.objectContaining({ name: "Alex", clientId: CLIENT_ID })]);
    expect(store.value.oauthCodes).toEqual({});
  });

  it("refuses a wrong verifier, a different redirect URI, a reused code and an expired code", async () => {
    const { signIn, token, code, clock } = setup();
    const getCode = async () =>
      new URL((await signIn({ name: "Alex", code: code() })).headers.get("Location")!).searchParams.get("code")!;
    const swap = (c: string, over: Record<string, string> = {}) =>
      token({ grant_type: "authorization_code", code: c, code_verifier: verifier, client_id: CLIENT_ID, redirect_uri: REDIRECT, ...over });

    const a = await getCode();
    expect(await (await swap(a, { code_verifier: "x".repeat(43) })).json()).toEqual({ error: "invalid_grant" });
    // Used once, whatever happened.
    expect(await (await swap(a)).json()).toEqual({ error: "invalid_grant" });

    const b = await getCode();
    expect((await swap(b, { redirect_uri: "https://chatgpt.com/connector/oauth/other" })).status).toBe(400);

    const c = await getCode();
    expect((await swap(c)).status).toBe(200);
    expect((await swap(c)).status).toBe(400);

    const d = await getCode();
    clock.now = new Date(clock.now.getTime() + 6 * 60_000);
    expect((await swap(d)).status).toBe(400);

    expect(await (await token({ grant_type: "password", username: "x" })).json()).toEqual({ error: "unsupported_grant_type" });
  });

  it("rotates the refresh token, and the old tokens stop working", async () => {
    const { connect, token, rpc } = setup();
    const first = await connect();
    const res = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token, client_id: CLIENT_ID });
    expect(res.status).toBe(200);
    const second = (await res.json()) as { access_token: string; refresh_token: string };
    expect(second.refresh_token).not.toBe(first.refresh_token);
    expect((await token({ grant_type: "refresh_token", refresh_token: first.refresh_token })).status).toBe(400);
    expect((await rpc(first.access_token, "tools/list")).status).toBe(401);
    expect((await rpc(second.access_token, "tools/list")).status).toBe(200);
  });

  it("access tokens last an hour", async () => {
    const { connect, rpc, clock } = setup();
    const t = await connect();
    clock.now = new Date(clock.now.getTime() + ACCESS_MS - 1000);
    expect((await rpc(t.access_token, "tools/list")).status).toBe(200);
    clock.now = new Date(clock.now.getTime() + 2000);
    expect((await rpc(t.access_token, "tools/list")).status).toBe(401);
  });

  it("revoking a connection from the admin page stops it at once", async () => {
    const { connect, rpc, auth, code, token } = setup();
    const t = await connect();
    const login = await auth.login(code(), "Kitchen");
    if (!login.ok) throw new Error("login failed");
    const session = (await auth.session(login.sessionId))!;
    const admin = await auth.admin(code(), session);
    if (!admin.ok) throw new Error("admin failed");
    const list = (await auth.listConnections(admin.grant, session))!;
    expect(list).toEqual([expect.objectContaining({ name: "Alex" })]);
    expect(list[0]!.target.startsWith(CONNECTION_PREFIX)).toBe(true);
    expect(await auth.revoke(admin.grant, session, list[0]!.target)).toBe("revoked");
    expect((await rpc(t.access_token, "tools/list")).status).toBe(401);
    expect((await token({ grant_type: "refresh_token", refresh_token: t.refresh_token })).status).toBe(400);
  });
});

describe("POST /mcp (#190)", () => {
  it("initialises with the instructions, and lists one write tool", async () => {
    const { connect, rpc } = setup();
    const t = await connect();
    const init = (await (await rpc(t.access_token, "initialize", { protocolVersion: "2025-06-18", capabilities: {} })).json()) as {
      result: { protocolVersion: string; instructions: string; capabilities: unknown };
    };
    expect(init.result.protocolVersion).toBe("2025-06-18");
    expect(init.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(init.result.instructions).toBe(INSTRUCTIONS);
    expect(INSTRUCTIONS.slice(0, 512)).toContain("add_to_family_board");

    const unknownVersion = (await (await rpc(t.access_token, "initialize", { protocolVersion: "1999-01-01" })).json()) as {
      result: { protocolVersion: string };
    };
    expect(unknownVersion.result.protocolVersion).toBe("2025-11-25");

    const list = (await (await rpc(t.access_token, "tools/list")).json()) as {
      result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] };
    };
    expect(list.result.tools.map((x) => x.name)).toEqual([TOOL_NAME]);
    expect(list.result.tools[0]!.annotations.readOnlyHint).toBe(false);
  });

  it("captures as chat, from the person who signed in, and replies with what was saved without IDs", async () => {
    const { connect, addText, calls } = setup();
    const t = await connect("Alex");
    const res = await addText(t.access_token, "Swimming on Saturday. We need milk.");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { structuredContent: unknown; content: { text: string }[]; isError: boolean } };
    const reply = {
      summary: "Added Milk to Shopping, and Swimming to the calendar for Saturday.",
      status: "saved",
      items: [
        { title: "Milk", type: "task", where: "Shopping", date: null, needsChecking: false },
        { title: "Swimming", type: "event", where: "Calendar", date: "2026-11-28", needsChecking: true },
      ],
    };
    expect(body.result.isError).toBe(false);
    expect(body.result.structuredContent).toEqual(reply);
    expect(JSON.parse(body.result.content[0]!.text)).toEqual(reply);
    expect(calls).toEqual([{ text: "Swimming on Saturday. We need milk.", from: "Alex", source: "chat", via: "ChatGPT" }]);
  });

  it("marks what Claude sends as from Claude, and lists it as Claude on the admin page", async () => {
    const { connect, addText, calls, auth, code } = setup();
    const t = await connect("Sam", CLAUDE);
    expect((await addText(t.access_token, "Bins out Tuesday")).status).toBe(200);
    expect(calls).toEqual([{ text: "Bins out Tuesday", from: "Sam", source: "chat", via: "Claude" }]);

    const login = await auth.login(code(), "Kitchen");
    if (!login.ok) throw new Error("login failed");
    const session = (await auth.session(login.sessionId))!;
    const admin = await auth.admin(code(), session);
    if (!admin.ok) throw new Error("admin failed");
    expect(await auth.listConnections(admin.grant, session)).toEqual([expect.objectContaining({ name: "Sam", app: "Claude" })]);
  });

  it("treats a connection saved before Claude could sign in as ChatGPT", async () => {
    const { connect, addText, calls, store } = setup();
    const t = await connect();
    // As saved by #191, read back through the schema like the real GCS store does.
    const old = structuredClone(store.value);
    for (const g of Object.values(old.oauthGrants)) delete (g as { app?: string }).app;
    store.value = BoardStateSchema.parse(old);
    await addText(t.access_token, "Milk");
    expect(calls[0]!.via).toBe("ChatGPT");
  });

  it("says still-sorting when the capture finished in the background", async () => {
    const { connect, addText } = setup({ outcome: { summary: "It's a lot, so I'm still sorting it.", saved: [], handedOff: { id: "later-1" } } });
    const t = await connect();
    const body = (await (await addText(t.access_token, "A whole week")).json()) as { result: { structuredContent: { status: string } } };
    expect(body.result.structuredContent.status).toBe("still-sorting");
  });

  it("reports empty, too long and failed captures as tool errors that added nothing", async () => {
    const empty = setup();
    const t1 = await empty.connect();
    const e = (await (await empty.addText(t1.access_token, "   ")).json()) as { result: { isError: boolean; structuredContent: unknown } };
    expect(e.result).toMatchObject({ isError: true, structuredContent: { summary: CHAT_ERRORS.empty.summary, status: "not-saved", items: [] } });
    const long = (await (await empty.addText(t1.access_token, "x".repeat(CHAT_MAX_CHARS + 1))).json()) as {
      result: { structuredContent: { summary: string } };
    };
    expect(long.result.structuredContent.summary).toBe(CHAT_ERRORS.tooLong.summary);
    expect(empty.calls).toEqual([]);

    const failing = setup({ captureFails: true });
    const t2 = await failing.connect();
    const f = (await (await failing.addText(t2.access_token, "secret words")).json()) as { result: { isError: boolean; structuredContent: { summary: string } } };
    expect(f.result.isError).toBe(true);
    expect(f.result.structuredContent.summary).toBe(CHAT_ERRORS.failed.summary);
    expect(JSON.stringify(failing.log.lines)).not.toContain("secret words");
  });

  it("shares the per-person rate limit", async () => {
    const { connect, addText } = setup({ limiter: new RateLimiter(1, 60_000) });
    const t = await connect();
    expect(((await (await addText(t.access_token, "one")).json()) as { result: { isError: boolean } }).result.isError).toBe(false);
    const second = (await (await addText(t.access_token, "two")).json()) as { result: { isError: boolean; structuredContent: { summary: string } } };
    expect(second.result.isError).toBe(true);
    expect(second.result.structuredContent.summary).toBe(CHAT_ERRORS.tooMany.summary);
  });

  it("answers notifications with 202, unknown methods and tools with errors, and refuses other web pages", async () => {
    const { connect, rpc, app } = setup();
    const t = await connect();
    const note = await app.request("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(note.status).toBe(202);
    expect(((await (await rpc(t.access_token, "resources/list")).json()) as { error: { code: number } }).error.code).toBe(-32601);
    expect(((await (await rpc(t.access_token, "tools/call", { name: "delete_everything", arguments: {} })).json()) as { error: { code: number } }).error.code).toBe(
      -32602,
    );
    expect((await rpc(t.access_token, "tools/list", undefined, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await app.request("/mcp", { method: "GET" })).status).toBe(405);
  });

  it("answers 503 when it isn't set up", async () => {
    const app = createApp({});
    expect((await app.request("/mcp", { method: "POST", body: "{}" })).status).toBe(503);
    expect((await app.request("/oauth/authorize")).status).toBe(503);
  });
});
