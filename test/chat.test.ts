import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { RateLimiter } from "../src/auth/rateLimit.js";
import { hashToken, voiceTokenVerifier } from "../src/auth/voiceTokens.js";
import type { CaptureInput, CaptureOutcome } from "../src/capture/service.js";
import { memoryLogger } from "../src/log.js";
import { CHAT_ERRORS, CHAT_MAX_CHARS } from "../src/routes/chat.js";

const SAM_TOKEN = "sam-test-token-0123456789abcdefghijklmnopqrstu";
const ALEX_TOKEN = "alex-test-token-0123456789abcdefghijklmn";

const SAVED: CaptureOutcome = {
  summary: "Added Milk to Shopping, and Swimming to the calendar for Saturday.",
  saved: [
    { kind: "task", id: "t1", title: "Milk", where: "Shopping", date: null, check: false },
    { kind: "event", id: "e1", title: "Swimming", where: "calendar", date: "2026-11-28", check: true },
  ],
};

function setup(options: { limiter?: RateLimiter; outcome?: CaptureOutcome; captureFails?: boolean } = {}) {
  const calls: CaptureInput[] = [];
  const log = memoryLogger();
  const app = createApp({
    chat: {
      verifyToken: voiceTokenVerifier({ Sam: hashToken(SAM_TOKEN), Alex: hashToken(ALEX_TOKEN) }),
      capture: async (input) => {
        if (options.captureFails) throw new Error(`Todoist exploded on: ${input.text}`);
        calls.push(input);
        return options.outcome ?? SAVED;
      },
      limiter: options.limiter,
      log,
    },
  });
  const post = (body: unknown, token: string | null = ALEX_TOKEN) =>
    app.request("/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return { app, calls, log, post };
}

describe("POST /chat (#183)", () => {
  it("captures as chat, takes who it's from from the token, and lists what was saved without IDs", async () => {
    const { post, calls } = setup();
    const res = await post({ text: "Swimming on Saturday. We need milk.", from: "Sam" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      summary: "Added Milk to Shopping, and Swimming to the calendar for Saturday.",
      status: "saved",
      items: [
        { title: "Milk", type: "task", where: "Shopping", date: null, needsChecking: false },
        { title: "Swimming", type: "event", where: "Calendar", date: "2026-11-28", needsChecking: true },
      ],
    });
    expect(calls).toEqual([{ text: "Swimming on Saturday. We need milk.", from: "Alex", source: "chat" }]);
  });

  it("says it's still sorting when the capture was handed to the background", async () => {
    const { post } = setup({ outcome: { summary: "Still working through it.", handedOff: { id: "x" }, saved: [] } });
    expect(await (await post({ text: "a long week" })).json()).toEqual({ summary: "Still working through it.", status: "still-sorting", items: [] });
  });

  it("says not-saved when nothing could be saved", async () => {
    const { post } = setup({ outcome: { summary: "Sorry, try again.", nothingSaved: true, saved: [] } });
    expect((await (await post({ text: "x" })).json()).status).toBe("not-saved");
  });

  it("takes up to 10,000 characters, and refuses more with a summary", async () => {
    const { post, calls } = setup();
    expect((await post({ text: "a".repeat(CHAT_MAX_CHARS) })).status).toBe(200);
    const res = await post({ text: "a".repeat(CHAT_MAX_CHARS + 1) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(CHAT_ERRORS.tooLong);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["missing text", {}, CHAT_ERRORS.badRequest],
    ["only spaces", { text: "   " }, CHAT_ERRORS.empty],
    ["text that isn't a string", { text: 42 }, CHAT_ERRORS.badRequest],
    ["a body that isn't JSON", "add milk", CHAT_ERRORS.badRequest],
  ])("rejects %s", async (_name, body, reply) => {
    const { post, calls } = setup();
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(reply);
    expect(calls).toHaveLength(0);
  });

  it("refuses a missing or wrong token", async () => {
    const { post, calls } = setup();
    expect((await post({ text: "milk" }, null)).status).toBe(401);
    const wrong = await post({ text: "milk" }, "not-a-real-token");
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual(CHAT_ERRORS.unauthorized);
    expect(calls).toHaveLength(0);
  });

  it("shares the per-person rate limit", async () => {
    const { post } = setup({ limiter: new RateLimiter(1, 60_000, () => 0) });
    expect((await post({ text: "milk" })).status).toBe(200);
    const limited = await post({ text: "milk" });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual(CHAT_ERRORS.tooMany);
    expect((await post({ text: "milk" }, SAM_TOKEN)).status).toBe(200);
  });

  it("answers 500 with a summary if the capture throws, and never logs the token or the text", async () => {
    const { post, log } = setup({ captureFails: true });
    const res = await post({ text: "secret plans for the party" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual(CHAT_ERRORS.failed);
    const all = JSON.stringify(log.lines);
    expect(all).not.toContain(ALEX_TOKEN);
    expect(all).not.toContain("secret plans");
  });

  it("answers 503 when it isn't set up", async () => {
    const res = await createApp({}).request("/chat", { method: "POST", body: "{}" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual(CHAT_ERRORS.notConfigured);
  });
});
