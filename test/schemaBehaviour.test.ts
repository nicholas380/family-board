import { readFileSync } from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { AlexaRequestSchema } from "../src/alexa/verify.js";
import { loadConfig } from "../src/config.js";
import {
  EmailExtractionSchema,
  ExtractionSchema,
  IsoDateSchema,
  ItemRefSchema,
  ProposedEventSchema,
  ProposedTaskSchema,
  TimeOfDaySchema,
} from "../src/domain/types.js";
import { ClaudeExtractor } from "../src/integrations/claude.js";
import { ClaudeEmailExtractor } from "../src/integrations/claudeEmail.js";
import { ClaudeShareExtractor } from "../src/integrations/claudeShare.js";
import { GcsProcessedStore } from "../src/integrations/gcsState.js";
import { GoogleCalendarStore } from "../src/integrations/googleCalendar.js";
import { memoryLogger } from "../src/log.js";
import { email } from "./emailFakes.js";
import { fixedRules } from "./fakes.js";

/**
 * Pins down exactly what our zod schemas accept, reject and produce, and the
 * JSON schemas Claude's strict tools are given. Written against zod 3 before
 * the zod 4 upgrade and kept so a future upgrade can't quietly change any of it.
 */

const ok = <T>(schema: { safeParse: (v: unknown) => { success: boolean; data?: T } }, value: unknown) => {
  const r = schema.safeParse(value);
  expect(r.success, `expected ${JSON.stringify(value)} to be accepted`).toBe(true);
  return r.data as T;
};
const bad = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) => {
  expect(schema.safeParse(value).success, `expected ${JSON.stringify(value)} to be rejected`).toBe(false);
};
const configFails = (env: Record<string, string>) => {
  expect(() => loadConfig(env)).toThrow(/^Invalid configuration: /);
};

describe("config", () => {
  it("applies every default when nothing is set", () => {
    expect(loadConfig({})).toEqual({
      PORT: 8080,
      TIMEZONE: "Europe/London",
      CLAUDE_MODEL: "claude-haiku-5-5",
      CLAUDE_TIMEOUT_MS: 20000,
      VOICE_BUDGET_MS: 20000,
      RULES_FRESH_WAIT_MS: 800,
      EMAIL_CLAUDE_MODEL: "claude-sonnet-5-5",
      EMAIL_CLAUDE_TIMEOUT_MS: 60000,
      EMAIL_MAX_PER_RUN: 10,
    });
  });

  it("treats blank values as unset, and drops variables it doesn't know", () => {
    const config = loadConfig({
      ANTHROPIC_API_KEY: "   ", CLAUDE_MODEL: "", CLAUDE_TIMEOUT_MS: "", EMAIL_MAX_PER_RUN: " ",
      VOICE_TOKENS: "", GMAIL_LABELS: "", HOME: "/root", PATH: "/bin",
    });
    expect(config).toEqual(loadConfig({}));
  });

  it("coerces numbers the same way", () => {
    expect(loadConfig({ PORT: "9000" }).PORT).toBe(9000);
    expect(loadConfig({ PORT: " 9000 " }).PORT).toBe(9000);
    expect(loadConfig({ PORT: "1e3" }).PORT).toBe(1000);
    expect(loadConfig({ PORT: "0x10" }).PORT).toBe(16);
    expect(loadConfig({ CLAUDE_TIMEOUT_MS: "2500" }).CLAUDE_TIMEOUT_MS).toBe(2500);
    expect(loadConfig({ EMAIL_MAX_PER_RUN: "100" }).EMAIL_MAX_PER_RUN).toBe(100);
  });

  it("accepts very large whole numbers, as before", () => {
    // Above Number.MAX_SAFE_INTEGER, but still a whole number.
    expect(loadConfig({ CLAUDE_TIMEOUT_MS: "1e20" }).CLAUDE_TIMEOUT_MS).toBe(1e20);
  });

  it.each([
    ["PORT", ""], ["PORT", "0"], ["PORT", "-1"], ["PORT", "80.5"], ["PORT", "abc"], ["PORT", "Infinity"],
    ["CLAUDE_TIMEOUT_MS", "0"], ["CLAUDE_TIMEOUT_MS", "1.5"], ["EMAIL_MAX_PER_RUN", "101"],
    ["EMAIL_CLAUDE_TIMEOUT_MS", "-5"],
  ])("rejects %s=%j", (key, value) => {
    configFails({ [key]: value });
  });

  it("reads VOICE_TOKENS exactly as before", () => {
    const lower = "a".repeat(64);
    const upper = "ABCDEF0123456789".repeat(4);
    expect(loadConfig({ VOICE_TOKENS: JSON.stringify({ Sam: lower, Alex: upper }) }).VOICE_TOKENS).toEqual({
      Sam: lower,
      Alex: upper,
    });
    expect(loadConfig({ VOICE_TOKENS: "{}" }).VOICE_TOKENS).toEqual({});
    expect(loadConfig({ VOICE_TOKENS: JSON.stringify({ ["x".repeat(40)]: lower }) }).VOICE_TOKENS).toBeDefined();
    for (const bad of [
      JSON.stringify({ Sam: "a".repeat(63) }),
      JSON.stringify({ Sam: "g".repeat(64) }),
      JSON.stringify({ "": lower }),
      JSON.stringify({ ["x".repeat(41)]: lower }),
      JSON.stringify({ Sam: 5 }),
      JSON.stringify([lower]),
      JSON.stringify(lower),
      "null",
      "{not json",
    ]) {
      configFails({ VOICE_TOKENS: bad });
    }
  });

  it("reads GMAIL_LABELS exactly as before", () => {
    expect(loadConfig({ GMAIL_LABELS: '["Family Inbox"]' }).GMAIL_LABELS).toEqual(["Family Inbox"]);
    for (const bad of ["[]", '[""]', '"Family Inbox"', "[1]", '{"a":"b"}', "Family Inbox"]) {
      configFails({ GMAIL_LABELS: bad });
    }
  });

  it("names only the failing settings, never their values", () => {
    expect(() => loadConfig({ PORT: "abc", VOICE_TOKENS: '{"Sam":"plain-secret"}', CLAUDE_TIMEOUT_MS: "1" })).toThrow(
      /^Invalid configuration: (PORT, VOICE_TOKENS|VOICE_TOKENS, PORT)$/,
    );
    try {
      loadConfig({ VOICE_TOKENS: '{"Sam":"plain-secret"}' });
    } catch (err) {
      expect((err as Error).message).not.toContain("plain-secret");
    }
  });
});

describe("dates, times and refs", () => {
  it.each(["2026-11-23", "2026-13-45", "0000-00-00"])("date %s accepted (format only, as before)", (v) => {
    ok(IsoDateSchema, v);
  });
  it.each(["2026-1-23", "23/11/2026", "2026-11-23T00:00:00Z", "", " 2026-11-23", 20261123])("date %j rejected", (v) => {
    bad(IsoDateSchema, v);
  });
  it.each(["00:00", "09:30", "23:59"])("time %s accepted", (v) => {
    ok(TimeOfDaySchema, v);
  });
  it.each(["24:00", "9:30", "12:60", "12:00:00", "", null])("time %j rejected", (v) => {
    bad(TimeOfDaySchema, v);
  });
  it.each(["E1", "T1", "E9999", "T120"])("ref %s accepted", (v) => {
    ok(ItemRefSchema, v);
  });
  it.each(["E0", "e1", "X1", "E10000", "E01", "E1 ", "t1", ""])("ref %j rejected", (v) => {
    bad(ItemRefSchema, v);
  });
});

describe("tasks and events", () => {
  const task = { title: "Swim kit", dueDate: null, project: "Kids", about: null, assignee: null };
  const event = { title: "Disco", date: "2026-12-04", startTime: null, endTime: null, location: null, about: null };

  it("fills the same defaults", () => {
    expect(ok(ProposedTaskSchema, task)).toEqual({ ...task, notes: "" });
    expect(ok(ProposedTaskSchema, { ...task, notes: undefined })).toEqual({ ...task, notes: "" });
    expect(ok(ProposedEventSchema, event)).toEqual({ ...event, details: "" });
    expect(ok(ExtractionSchema, { events: [event], tasks: [task], summary: "", informationOnly: false })).toEqual({
      events: [{ ...event, details: "", inferred: false, assumed: null }],
      tasks: [{ ...task, notes: "", inferred: false, assumed: null, rule: null, forEvent: null }],
      summary: "",
      informationOnly: false,
    });
  });

  it("treats a blank assumption or rule as none, and trims them", () => {
    const parsed = ok(ExtractionSchema, {
      events: [{ ...event, assumed: "  " }],
      tasks: [{ ...task, assumed: " 6 read as 6pm ", rule: "" }],
      summary: "",
      informationOnly: false,
    });
    expect(parsed.events[0]!.assumed).toBeNull();
    expect(parsed.tasks[0]).toMatchObject({ assumed: "6 read as 6pm", rule: null });
  });

  describe("an event's last day (#228)", () => {
    const parse = (lastDate: unknown) =>
      ok(ExtractionSchema, { events: [{ ...event, lastDate }], tasks: [], summary: "", informationOnly: false }).events[0]!;

    it("keeps a last day after the first, up to 31 days on", () => {
      expect(parse("2026-12-06").lastDate).toBe("2026-12-06");
      expect(parse("2027-01-04").lastDate).toBe("2027-01-04");
      expect(ok(ProposedEventSchema, { ...event, lastDate: "2026-12-05" }).lastDate).toBe("2026-12-05");
    });

    it.each([
      ["blank", ""], ["null", null], ["missing", undefined], ["the same day", "2026-12-04"], ["the day before", "2026-12-03"],
      ["32 days on", "2027-01-05"], ["not a real day", "2026-02-30"],
    ])("drops one that's %s, leaving a one-day event", (_n, lastDate) => {
      expect(parse(lastDate)).not.toHaveProperty("lastDate");
      expect(ok(ProposedEventSchema, { ...event, lastDate })).not.toHaveProperty("lastDate");
    });

    it("rejects one that isn't a date at all", () => {
      bad(ProposedEventSchema, { ...event, lastDate: "29th" });
    });
  });

  it("strips unknown keys", () => {
    expect(ok(ProposedTaskSchema, { ...task, id: "real-id", extra: 1 })).toEqual({ ...task, notes: "" });
  });

  it.each([
    ["empty title", { ...task, title: "" }],
    ["title over 200", { ...task, title: "x".repeat(201) }],
    ["empty project", { ...task, project: "" }],
    ["missing dueDate", { title: "x", project: "Kids", about: null, assignee: null }],
    ["undefined about", { ...task, about: undefined }],
    ["notes over 1000", { ...task, notes: "x".repeat(1001) }],
    ["notes null", { ...task, notes: null }],
  ])("task with %s rejected", (_n, v) => {
    bad(ProposedTaskSchema, v);
  });

  it.each([
    ["forEvent -1", -1], ["forEvent 1.5", 1.5], ["forEvent as text", "0"],
  ])("extracted task with %s rejected", (_n, forEvent) => {
    bad(ExtractionSchema, { events: [], tasks: [{ ...task, forEvent }], summary: "", informationOnly: false });
  });

  it("accepts the boundaries", () => {
    ok(ProposedTaskSchema, { ...task, title: "x".repeat(200), notes: "x".repeat(1000) });
    ok(ProposedEventSchema, { ...event, details: "x".repeat(2000) });
    bad(ProposedEventSchema, { ...event, details: "x".repeat(2001) });
  });

  it("reports nested issue paths the same way (used in logs)", () => {
    const r = ExtractionSchema.safeParse({ events: [], tasks: [{ ...task, title: "" }], summary: 1, informationOnly: false });
    expect(r.success).toBe(false);
    const paths = r.error!.issues.map((i) => i.path.join(".")).sort();
    expect(paths).toEqual(["summary", "tasks.0.title"]);
  });
});

describe("email extraction", () => {
  const base = { events: [], tasks: [], summary: "", informationOnly: false };
  const changes = { title: null, date: null, startTime: null, endTime: null, location: null, details: null, dueDate: null };

  it("defaults updates, cancellations and suggestions to empty", () => {
    expect(ok(EmailExtractionSchema, base)).toEqual({ ...base, updates: [], cancellations: [], suggestions: [] });
  });

  it("needs every change field, null for no change", () => {
    ok(EmailExtractionSchema, { ...base, updates: [{ ref: "E1", changes, reason: "r" }] });
    const { location: _, ...missingOne } = changes;
    bad(EmailExtractionSchema, { ...base, updates: [{ ref: "E1", changes: missingOne, reason: "r" }] });
    bad(EmailExtractionSchema, { ...base, updates: [{ ref: "E1", changes: { ...changes, date: "Friday" }, reason: "r" }] });
    bad(EmailExtractionSchema, { ...base, updates: [{ ref: "E1", changes, reason: "" }] });
  });

  it("caps updates and cancellations at 20", () => {
    const c = (n: number) => Array.from({ length: n }, () => ({ ref: "E1", reason: "r" }));
    ok(EmailExtractionSchema, { ...base, cancellations: c(20) });
    bad(EmailExtractionSchema, { ...base, cancellations: c(21) });
  });
});

describe("outside API shapes", () => {
  it("reads Alexa slots as a record, with or without values", () => {
    const req = (slots: unknown) => ({
      version: "1.0",
      request: { type: "IntentRequest", requestId: "r", timestamp: "t", intent: { name: "CaptureIntent", slots } },
    });
    const parsed = ok<{ request: { intent?: { slots?: Record<string, { name: string; value?: string }> } } }>(
      AlexaRequestSchema,
      req({ request: { name: "request", value: "milk" }, other: { name: "other" } }),
    );
    expect(parsed.request.intent!.slots).toEqual({ request: { name: "request", value: "milk" }, other: { name: "other" } });
    ok(AlexaRequestSchema, req(undefined));
    bad(AlexaRequestSchema, req({ request: { value: "milk" } }));
    bad(AlexaRequestSchema, req([{ name: "request" }]));
  });
});

describe("stored state and calendar records", () => {
  const gcs = (body: unknown) =>
    new GcsProcessedStore({
      bucket: "b",
      getAccessToken: async () => "t",
      fetch: (async () => new Response(JSON.stringify(body), { headers: { "x-goog-generation": "1" } })) as typeof fetch,
    });

  it("reads the processed-state file with the same defaults and checks", async () => {
    expect((await gcs({}).load()).state).toEqual({ processed: {}, failures: {} });
    expect((await gcs({ processed: { m1: "2026-11-20T00:00:00Z" }, other: 1 }).load()).state).toEqual({
      processed: { m1: "2026-11-20T00:00:00Z" },
      failures: {},
    });
    await expect(gcs({ processed: { m1: 5 } }).load()).rejects.toThrow();
    await expect(gcs({ failures: { m1: { count: -1, lastAt: "x" } } }).load()).rejects.toThrow();
    await expect(gcs({ failures: { m1: { count: 1.5, lastAt: "x" } } }).load()).rejects.toThrow();
    await expect(gcs({ processed: ["m1"] }).load()).rejects.toThrow();
  });

  it("reads a calendar event's private properties as a record of strings", async () => {
    const cal = (privateProps: unknown) =>
      new GoogleCalendarStore({
        calendarId: "c",
        getAccessToken: async () => "t",
        timeZone: "Europe/London",
        log: memoryLogger(),
        fetch: (async () =>
          new Response(
            JSON.stringify({ id: "e1", start: { date: "2026-12-01" }, extendedProperties: { private: privateProps } }),
          )) as typeof fetch,
      });
    expect(await cal({ createdBy: "family-board", proposed: "true" }).get("e1")).toMatchObject({ createdByService: true, proposed: true });
    expect(await cal(undefined).get("e1")).toMatchObject({ createdByService: false, proposed: false });
    await expect(cal({ proposed: true }).get("e1")).rejects.toThrow();
  });
});

describe("Claude's strict tool schemas", () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/strict-tool-schemas.json", import.meta.url), "utf8")) as Record<
    string,
    Anthropic.Tool
  >;
  const toolOf = (body: Anthropic.MessageCreateParamsNonStreaming) => body.tools![0] as Anthropic.Tool;
  const common = { createMessage: async () => { throw new Error("unused"); }, timeZone: "Europe/London", log: memoryLogger(), instructions: "i" };

  it("voice capture's tool is unchanged", () => {
    const x = new ClaudeExtractor({ ...common, rules: fixedRules(""), model: "m", timeoutMs: 1 });
    const tool = toolOf(x.buildRequest({ text: "x", from: "Sam", source: "siri" }, ""));
    expect(tool.input_schema).toEqual(fixture.record_capture!.input_schema);
    expect(tool.strict).toBe(true);
  });

  it("the email tool is unchanged (with moreDetails, forEvent and forRef for #60; no separate suggestions, #113)", () => {
    const x = new ClaudeEmailExtractor({ ...common, model: "m", timeoutMs: 1 });
    const tool = toolOf(
      x.buildRequest({ email: email(), attachments: [], senderTrusted: true, rulesText: "", existing: [], deadlineAt: 0 }),
    );
    expect(tool.input_schema).toEqual(fixture.record_extraction!.input_schema);
    expect(tool.strict).toBe(true);
  });

  it("the share tool has the email tool's shape, with updates and cancellations (#60)", () => {
    const x = new ClaudeShareExtractor({ ...common, model: "m", timeoutMs: 1 });
    const tool = toolOf(
      x.buildRequest({ file: { kind: "pdf", mediaType: "application/pdf", data: "" }, note: null, from: "Sam", rulesText: "", existing: [], deadlineAt: 0 }),
    );
    expect(tool.input_schema).toEqual(fixture.record_extraction!.input_schema);
    expect(tool.strict).toBe(true);
  });
});
