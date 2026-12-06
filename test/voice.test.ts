import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { RateLimiter } from "../src/auth/rateLimit.js";
import { hashToken, voiceTokenVerifier } from "../src/auth/voiceTokens.js";
import type { CaptureInput } from "../src/capture/service.js";
import { memoryLogger } from "../src/log.js";
import { VOICE_ERRORS } from "../src/routes/voice.js";

const SAM_TOKEN = "sam-test-token-0123456789abcdefghijklmnopqrstu";
const ALEX_TOKEN = "alex-test-token-0123456789abcdefghijklmn";

function setup(options: { limiter?: RateLimiter; captureFails?: boolean } = {}) {
  const calls: CaptureInput[] = [];
  const log = memoryLogger();
  const app = createApp({
    voice: {
      verifyToken: voiceTokenVerifier({ Sam: hashToken(SAM_TOKEN), Alex: hashToken(ALEX_TOKEN) }),
      capture: async (input) => {
        if (options.captureFails) throw new Error(`Todoist exploded on: ${input.text}`);
        calls.push(input);
        return { summary: "Added milk to Shopping." };
      },
      limiter: options.limiter,
      log,
    },
  });
  const post = (body: unknown, token: string | null = SAM_TOKEN) =>
    app.request("/voice", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return { app, calls, log, post };
}

describe("POST /voice auth", () => {
  it("refuses a request with no token, without detail", async () => {
    const { post, calls } = setup();
    const res = await post({ text: "add milk" }, null);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(VOICE_ERRORS.unauthorized);
    expect(calls).toHaveLength(0);
  });

  it("refuses a wrong token", async () => {
    const { post, calls } = setup();
    const res = await post({ text: "add milk" }, "not-a-real-token");
    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  it("refuses a malformed Authorization header", async () => {
    const { app } = setup();
    const res = await app.request("/voice", {
      method: "POST",
      headers: { Authorization: SAM_TOKEN },
      body: JSON.stringify({ text: "add milk" }),
    });
    expect(res.status).toBe(401);
  });

  it("accepts the right token and takes the speaker from it, not the body", async () => {
    const { post, calls } = setup();
    const res = await post({ text: "add milk", from: "Alex" }, SAM_TOKEN);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ summary: "Added milk to Shopping." });
    expect(calls).toEqual([{ text: "add milk", from: "Sam", source: "siri" }]);
  });

  it("tells the phones apart", async () => {
    const { post, calls } = setup();
    await post({ text: "add bread" }, ALEX_TOKEN);
    expect(calls[0]!.from).toBe("Alex");
  });

  it("never logs the token or the text", async () => {
    const { post, log } = setup();
    await post({ text: "secret plans for the party" }, SAM_TOKEN);
    await post({ text: "add milk" }, "wrong-token");
    const all = JSON.stringify(log.lines);
    expect(all).not.toContain(SAM_TOKEN);
    expect(all).not.toContain("wrong-token");
    expect(all).not.toContain("secret plans");
  });
});

describe("POST /voice body", () => {
  it.each([
    ["missing text", {}],
    ["empty text", { text: "" }],
    ["only spaces", { text: "   " }],
    ["text over 1000 characters", { text: "a".repeat(1001) }],
    ["text that isn't a string", { text: 42 }],
  ])("rejects %s", async (_name, body) => {
    const { post, calls } = setup();
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it("rejects a body that isn't JSON", async () => {
    const { post } = setup();
    expect((await post("add milk")).status).toBe(400);
  });

  it("accepts exactly 1000 characters", async () => {
    const { post } = setup();
    expect((await post({ text: "a".repeat(1000) })).status).toBe(200);
  });
});

describe("POST /voice rate limit", () => {
  it("allows 20 requests a minute per phone, then answers 429", async () => {
    let now = 0;
    const { post } = setup({ limiter: new RateLimiter(20, 60_000, () => now) });
    for (let i = 0; i < 20; i++) expect((await post({ text: "add milk" })).status).toBe(200);
    const limited = await post({ text: "add milk" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    // Another phone isn't affected.
    expect((await post({ text: "add milk" }, ALEX_TOKEN)).status).toBe(200);
    now = 60_000;
    expect((await post({ text: "add milk" })).status).toBe(200);
  });
});

describe("POST /voice without secrets", () => {
  it("answers 503 Not configured", async () => {
    const res = await createApp().request("/voice", {
      method: "POST",
      headers: { Authorization: `Bearer ${SAM_TOKEN}` },
      body: JSON.stringify({ text: "add milk" }),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(VOICE_ERRORS.notConfigured);
  });
});

describe("POST /voice error replies", () => {
  const SECRET_TEXT = "surprise party for Alex";

  /** Every error has a short spoken summary, and echoes neither the token nor the text. */
  async function expectError(res: Response, status: number, expected: { error: string; summary: string }) {
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body).toEqual(expected);
    expect(body.summary.length).toBeGreaterThan(0);
    expect(body.summary.length).toBeLessThan(120);
    const raw = JSON.stringify(body);
    expect(raw).not.toContain(SAM_TOKEN);
    expect(raw).not.toContain("wrong-token-value");
    expect(raw).not.toContain(SECRET_TEXT);
  }

  it("400: body that isn't JSON", async () => {
    const { post } = setup();
    await expectError(await post(`not json ${SECRET_TEXT}`), 400, VOICE_ERRORS.badRequest);
  });

  it("400: text missing or not a string", async () => {
    const { post } = setup();
    await expectError(await post({ words: SECRET_TEXT }), 400, VOICE_ERRORS.badRequest);
    await expectError(await post({ text: 42 }), 400, VOICE_ERRORS.badRequest);
  });

  it("400: empty text", async () => {
    const { post } = setup();
    await expectError(await post({ text: "   " }), 400, VOICE_ERRORS.empty);
  });

  it("400: text over 1000 characters", async () => {
    const { post } = setup();
    await expectError(await post({ text: `${SECRET_TEXT} `.repeat(50) }), 400, VOICE_ERRORS.tooLong);
  });

  it("401: missing or wrong token", async () => {
    const { post } = setup();
    await expectError(await post({ text: SECRET_TEXT }, null), 401, VOICE_ERRORS.unauthorized);
    await expectError(await post({ text: SECRET_TEXT }, "wrong-token-value"), 401, VOICE_ERRORS.unauthorized);
  });

  it("413: body over 16 KB", async () => {
    const { post } = setup();
    await expectError(await post({ text: SECRET_TEXT.repeat(1000) }), 413, VOICE_ERRORS.tooLong);
  });

  it("429: too many requests", async () => {
    const { post } = setup({ limiter: new RateLimiter(1, 60_000, () => 0) });
    await post({ text: "add milk" });
    await expectError(await post({ text: SECRET_TEXT }), 429, VOICE_ERRORS.tooMany);
  });

  it("500: capture fails", async () => {
    const { post } = setup({ captureFails: true });
    await expectError(await post({ text: SECRET_TEXT }), 500, VOICE_ERRORS.failed);
  });

  it("503: not configured", async () => {
    const res = await createApp().request("/voice", {
      method: "POST",
      headers: { Authorization: `Bearer ${SAM_TOKEN}` },
      body: JSON.stringify({ text: SECRET_TEXT }),
    });
    await expectError(res, 503, VOICE_ERRORS.notConfigured);
  });

  it("gives every error status a summary", () => {
    for (const reply of Object.values(VOICE_ERRORS)) {
      expect(reply.error).toBeTruthy();
      expect(reply.summary).toMatch(/[.!]$/);
    }
  });
});
