import { describe, expect, it } from "vitest";
import {
  CalendarAdminError,
  GoogleCalendarAdmin,
  type CalendarAdmin,
  type RawEvent,
  type TextFields,
} from "../src/integrations/calendarAdmin.js";
import { CREATED_BY_MARKER } from "../src/integrations/types.js";
import { applyFixes, formatPlan, formatResult, planFixes, visible } from "../src/text/calendarFix.js";

const TZ = "Europe/London";
const GARBLED = "Santaâ\u0080\u0099s";

/** An in-memory calendar that records every patch. */
class FakeAdmin implements CalendarAdmin {
  patches: { id: string; fields: TextFields }[] = [];
  failFor = new Set<string>();
  constructor(public events: RawEvent[]) {}
  async listAll() {
    return this.events.map((e) => ({ ...e }));
  }
  async patchText(id: string, fields: TextFields) {
    if (this.failFor.has(id)) throw new CalendarAdminError("PATCH returned 500", 500);
    this.patches.push({ id, fields });
    const e = this.events.find((x) => x.id === id)!;
    Object.assign(e, fields);
  }
}

const imported = (): RawEvent[] => [
  // The real case: Latin-1 mojibake, a leading time matching the start, a trailing space. 14:30 GMT.
  { id: "_a1", summary: `1430 ${GARBLED} grotto at Brothers in Arms `, start: { dateTime: "2026-12-12T14:30:00Z" } },
  // Windows-1252 form in the description only.
  { id: "_a2", summary: "Nativity", description: "Parentsâ€™ evening after", location: "School hall", start: { date: "2026-12-10" } },
  // Fine as it is.
  { id: "_a3", summary: "Swimming", description: "Bring goggles", start: { dateTime: "2026-12-01T17:00:00Z" } },
  // A weekly series, garbled once on its master.
  { id: "_s1", summary: "CafÃ© club", recurrence: ["RRULE:FREQ=WEEKLY"], start: { dateTime: "2026-11-02T10:00:00Z" } },
  // A leading time that doesn't match the start (09:00 in London): not suggested.
  { id: "_a4", summary: "1430 pick up", start: { dateTime: "2026-12-02T09:00:00Z" } },
  // Location with a trailing space only. In BST: 13:00Z is 14:00 London.
  { id: "_a5", summary: "1400 Sports day", location: "Field ", start: { dateTime: "2026-06-18T13:00:00Z" } },
];

describe("planFixes", () => {
  it("lists only events that change, with only the fields that change", () => {
    const plan = planFixes(imported(), { timeZone: TZ, stripTimes: false });
    expect(plan.fixes.map((f) => [f.event.id, f.changes])).toEqual([
      ["_a5", { location: "Field" }],
      ["_s1", { summary: "Café club" }],
      ["_a2", { description: "Parents’ evening after" }],
      ["_a1", { summary: "1430 Santa’s grotto at Brothers in Arms" }],
    ]);
  });

  it("only suggests leading times without --strip-times, and only when they match the start time", () => {
    const plan = planFixes(imported(), { timeZone: TZ, stripTimes: false });
    expect(plan.timeSuggestions.map((s) => [s.event.id, s.time, s.after])).toEqual([
      ["_a5", "14:00", "Sports day"],
      ["_a1", "14:30", "Santa’s grotto at Brothers in Arms"],
    ]);
    expect(plan.fixes.find((f) => f.event.id === "_a1")!.changes.summary).toBe("1430 Santa’s grotto at Brothers in Arms");
  });

  it("strips matching leading times with --strip-times", () => {
    const plan = planFixes(imported(), { timeZone: TZ, stripTimes: true });
    const changes = Object.fromEntries(plan.fixes.map((f) => [f.event.id, f.changes]));
    expect(changes._a1).toEqual({ summary: "Santa’s grotto at Brothers in Arms" });
    expect(changes._a5).toEqual({ summary: "Sports day", location: "Field" });
    expect(changes._a4).toBeUndefined();
    // "14:30 " is recognised too, but never on an all-day event.
    const colon = planFixes(
      [
        { id: "c", summary: "14:30 Grotto", start: { dateTime: "2026-12-12T14:30:00Z" } },
        { id: "d", summary: "1430 Grotto", start: { date: "2026-12-12" } },
      ],
      { timeZone: TZ, stripTimes: true },
    );
    expect(colon.fixes.map((f) => [f.event.id, f.changes.summary])).toEqual([["c", "Grotto"]]);
  });

  it("skips cancelled events", () => {
    expect(planFixes([{ id: "x", status: "cancelled", summary: GARBLED }], { timeZone: TZ, stripTimes: false }).fixes).toEqual([]);
  });
});

describe("dry run and --apply", () => {
  it("the dry run writes nothing, and says so with a count", async () => {
    const admin = new FakeAdmin(imported());
    const plan = planFixes(await admin.listAll(), { timeZone: TZ, stripTimes: false });
    const out = formatPlan(plan, { apply: false, stripTimes: false }).join("\n");
    expect(admin.patches).toEqual([]);
    expect(out).toContain("4 events would change (2 title, 1 description, 1 location). Nothing has been written");
    expect(out).toContain("Could also remove the leading time (2)");
    // Control characters are shown, not printed raw.
    expect(out).toContain("Santaâ\\u0080\\u0099s");
    expect(out).not.toMatch(/[\u0080-\u009f]/);
  });

  it("--apply patches only changed fields on only changed events, never adding the marker", async () => {
    const admin = new FakeAdmin(imported());
    const plan = planFixes(await admin.listAll(), { timeZone: TZ, stripTimes: false });
    const sleeps: number[] = [];
    const result = await applyFixes(admin, plan.fixes, { sleep: async (ms) => void sleeps.push(ms) });
    expect(result).toEqual({ done: 4, failures: [] });
    expect(admin.patches.map((p) => p.id).sort()).toEqual(["_a1", "_a2", "_a5", "_s1"]);
    for (const p of admin.patches) {
      expect(Object.keys(p.fields).every((k) => ["summary", "description", "location"].includes(k))).toBe(true);
      expect(JSON.stringify(p.fields)).not.toContain(CREATED_BY_MARKER);
    }
    // A pause between patches, not before the first.
    expect(sleeps).toEqual([250, 250, 250]);
    // The repeating series is patched once, on its master.
    expect(admin.patches.filter((p) => p.id === "_s1")).toHaveLength(1);
    // Running again finds nothing left to do.
    expect(planFixes(await admin.listAll(), { timeZone: TZ, stripTimes: false }).fixes).toEqual([]);
  });

  it("reports failures and carries on with the rest", async () => {
    const admin = new FakeAdmin(imported());
    admin.failFor.add("_a2");
    const plan = planFixes(await admin.listAll(), { timeZone: TZ, stripTimes: false });
    const result = await applyFixes(admin, plan.fixes, { sleep: async () => {} });
    expect(result.done).toBe(3);
    expect(result.failures.map((f) => [f.fix.event.id, f.error])).toEqual([["_a2", "PATCH returned 500"]]);
    const out = formatResult(result).join("\n");
    expect(out).toContain("Done: 3 changed, 1 failed.");
    expect(out).toContain('Failed: 2026-12-10 "Nativity" (event _a2): PATCH returned 500');
  });

  it("shows control characters visibly", () => {
    expect(visible("a\u0080b\nc")).toBe('"a\\u0080b\\nc"');
  });
});

describe("GoogleCalendarAdmin", () => {
  interface Call { method: string; url: string; body: unknown }
  function admin(answer: (call: Call, n: number) => { status?: number; json?: unknown; headers?: Record<string, string> }) {
    const calls: Call[] = [];
    const sleeps: number[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = { method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      const a = answer(call, calls.length);
      return new Response(a.json === undefined ? null : JSON.stringify(a.json), { status: a.status ?? 200, headers: a.headers });
    }) as typeof globalThis.fetch;
    const a = new GoogleCalendarAdmin({
      calendarId: "family@group.calendar.google.com",
      getAccessToken: async () => "tok",
      fetch,
      sleep: async (ms) => void sleeps.push(ms),
    });
    return { a, calls, sleeps };
  }

  it("lists every page with repeating series as one event each, leaving out cancelled ones", async () => {
    const { a, calls } = admin((call) =>
      call.url.includes("pageToken=p2")
        ? { json: { items: [{ id: "b", summary: "B" }, { id: "c", status: "cancelled" }] } }
        : { json: { items: [{ id: "a", summary: "A", recurrence: ["RRULE:FREQ=WEEKLY"] }], nextPageToken: "p2" } },
    );
    expect((await a.listAll()).map((e) => e.id)).toEqual(["a", "b"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toContain("singleEvents=false");
    expect(calls[0]!.url).not.toContain("timeMin");
  });

  it("patches only the given text fields, without notifying guests", async () => {
    const { a, calls } = admin(() => ({ json: { id: "e1" } }));
    await a.patchText("e1", { summary: "Santa’s grotto" });
    expect(calls).toEqual([
      {
        method: "PATCH",
        url: "https://www.googleapis.com/calendar/v3/calendars/family%40group.calendar.google.com/events/e1?sendUpdates=none",
        body: { summary: "Santa’s grotto" },
      },
    ]);
  });

  it("retries rate limits (429, or 403 rateLimitExceeded), honouring Retry-After", async () => {
    const { a, calls, sleeps } = admin((_call, n) =>
      n === 1
        ? { status: 429, headers: { "Retry-After": "3" } }
        : n === 2
          ? { status: 403, json: { error: { errors: [{ reason: "rateLimitExceeded" }] } } }
          : { json: { id: "e1" } },
    );
    await a.patchText("e1", { location: "Hall" });
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([3000, 2000]);
  });

  it("doesn't retry a plain 403, and says why without the response body", async () => {
    const { a, calls } = admin(() => ({ status: 403, json: { error: { errors: [{ reason: "forbidden" }], message: "secret-ish detail" } } }));
    const err = await a.patchText("e1", { summary: "x" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarAdminError);
    expect((err as Error).message).toBe("PATCH returned 403 (forbidden)");
    expect(calls).toHaveLength(1);
  });
});
