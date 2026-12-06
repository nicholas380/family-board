import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, missingAlexaSettings, missingEmailJobSettings, missingVoiceSettings } from "../src/config.js";

describe("app", () => {
  const app = createApp();

  it("answers the health check", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("answers the browser's favicon request with an empty 204 it can cache", async () => {
    const res = await app.request("/favicon.ico");
    expect(res.status).toBe(204);
    expect(res.headers.get("cache-control")).toContain("max-age");
  });

  it("says the board isn't set up yet without its settings", async () => {
    const res = await app.request("/board");
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("Not set up yet");
  });

  it("answers 503 on /share when it isn't configured", async () => {
    const res = await app.request("/share", { method: "POST" });
    expect(res.status).toBe(503);
  });

  it("answers 503 on /alexa when it isn't configured", async () => {
    const res = await app.request("/alexa", { method: "POST", body: "{}" });
    expect(res.status).toBe(503);
  });
});

describe("config", () => {
  it("uses sensible defaults", () => {
    const config = loadConfig({});
    expect(config.PORT).toBe(8080);
    expect(config.TIMEZONE).toBe("Europe/London");
  });

  it("names a bad setting without revealing its value", () => {
    expect(() => loadConfig({ PORT: "not-a-number" })).toThrow(/PORT/);
  });

  it("defaults the Claude model and timeout, and treats blank secrets as unset", () => {
    const config = loadConfig({ ANTHROPIC_API_KEY: "", CLAUDE_MODEL: "", CLAUDE_TIMEOUT_MS: "" });
    expect(config.CLAUDE_MODEL).toBe("claude-haiku-5-5");
    expect(config.CLAUDE_TIMEOUT_MS).toBe(20000);
    expect(config.ANTHROPIC_API_KEY).toBeUndefined();
    expect(missingVoiceSettings(config)).toEqual(["ANTHROPIC_API_KEY", "TODOIST_API_TOKEN", "VOICE_TOKENS"]);
    expect(missingAlexaSettings(config)).toEqual(["ANTHROPIC_API_KEY", "TODOIST_API_TOKEN", "ALEXA_SKILL_ID"]);
  });

  it("reads the email job's settings, with defaults", () => {
    const config = loadConfig({ GMAIL_LABELS: '["Family Inbox","Family Inbox/School - Oakfield"]' });
    expect(config.GMAIL_LABELS).toEqual(["Family Inbox", "Family Inbox/School - Oakfield"]);
    expect(config.EMAIL_CLAUDE_MODEL).toBe("claude-sonnet-5-5");
    expect(config.EMAIL_CLAUDE_TIMEOUT_MS).toBe(60000);
    expect(config.EMAIL_MAX_PER_RUN).toBe(10);
    expect(missingEmailJobSettings(config)).toEqual([
      "ANTHROPIC_API_KEY", "TODOIST_API_TOKEN", "GMAIL_USER", "STATE_BUCKET", "JOB_AUDIENCE", "SCHEDULER_SA_EMAIL",
    ]);
    expect(() => loadConfig({ GMAIL_LABELS: '"Family Inbox"' })).toThrow("Invalid configuration: GMAIL_LABELS");
    expect(() => loadConfig({ GMAIL_LABELS: "[]" })).toThrow("Invalid configuration: GMAIL_LABELS");
  });

  it("reads VOICE_TOKENS as JSON of name to hash", () => {
    const hash = "a".repeat(64);
    const config = loadConfig({ VOICE_TOKENS: JSON.stringify({ Sam: hash }) });
    expect(config.VOICE_TOKENS).toEqual({ Sam: hash });
  });

  it("rejects VOICE_TOKENS that aren't hashes, without echoing them", () => {
    let message = "";
    try {
      loadConfig({ VOICE_TOKENS: '{"Sam":"plain-token-oops"}' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe("Invalid configuration: VOICE_TOKENS");
    expect(() => loadConfig({ VOICE_TOKENS: "not json" })).toThrow("Invalid configuration: VOICE_TOKENS");
  });
});
