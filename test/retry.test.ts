import { describe, expect, it } from "vitest";
import { DeadlineError } from "../src/abort.js";
import { GoogleCalendarStore } from "../src/integrations/googleCalendar.js";
import { type AttemptFailure, retryAfterMs, sleep, withReadRetries } from "../src/integrations/retry.js";
import { TodoistAdminError, TodoistRestAdmin } from "../src/integrations/todoistAdmin.js";
import { TodoistTaskStore } from "../src/integrations/todoist.js";
import { memoryLogger } from "../src/log.js";

/** A sleep that doesn't wait, and remembers how long it was asked to. */
function fakeSleep() {
  const waits: number[] = [];
  const fn = async (ms: number, signal?: AbortSignal) => {
    waits.push(ms);
    if (signal?.aborted) throw new DeadlineError();
  };
  return { fn, waits };
}

type Result = { ok: true; value: unknown } | { ok: false; failure: AttemptFailure };

const fail = (status: number, extra: Partial<AttemptFailure> = {}): Result => ({
  ok: false,
  failure: { error: new Error(`HTTP ${status}`), retryable: status === 429 || status >= 500, fields: { status }, ...extra },
});
const ok = (value: unknown): Result => ({ ok: true, value });

/** An attempt function that plays back a script of results, one per try. */
function script(results: Result[]) {
  let n = 0;
  const attempt = async (): Promise<Result> => {
    const r = results[Math.min(n, results.length - 1)]!;
    n++;
    return r;
  };
  return { attempt, tries: () => n };
}

describe("retryAfterMs", () => {
  it("reads whole seconds", () => {
    expect(retryAfterMs("3")).toBe(3000);
  });
  it("reads an HTTP date", () => {
    const now = Date.parse("2026-11-23T21:00:00Z");
    expect(retryAfterMs("Mon, 23 Nov 2026 21:00:02 GMT", now)).toBe(2000);
  });
  it("ignores a missing or unreadable header", () => {
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs("soon")).toBeNull();
  });
});

describe("withReadRetries", () => {
  it("retries a read after a 5xx, and only warns when it then works", async () => {
    const log = memoryLogger();
    const { fn, waits } = fakeSleep();
    const s = script([fail(503), ok("data")]);
    await expect(withReadRetries(s.attempt, { service: "todoist", method: "GET", log, sleep: fn })).resolves.toBe("data");
    expect(s.tries()).toBe(2);
    expect(waits).toEqual([500]);
    expect(log.lines.map((l) => [l.severity, l.message])).toEqual([
      ["WARNING", "todoist.request_retry"],
      ["WARNING", "todoist.request_recovered"],
    ]);
  });

  it("gives up after three tries with one ERROR", async () => {
    const log = memoryLogger();
    const { fn, waits } = fakeSleep();
    const s = script([fail(503)]);
    await expect(withReadRetries(s.attempt, { service: "todoist", method: "GET", log, sleep: fn })).rejects.toThrow("HTTP 503");
    expect(s.tries()).toBe(3);
    expect(waits).toEqual([500, 1500]);
    const errors = log.lines.filter((l) => l.severity === "ERROR");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: "todoist.request_failed", fields: { method: "GET", status: 503, attempts: 3 } });
  });

  it("retries network errors and 429", async () => {
    const { fn } = fakeSleep();
    const network = script([
      { ok: false, failure: { error: new Error("reset"), retryable: true, fields: { error: "TypeError" } } },
      ok(1),
    ]);
    await expect(withReadRetries(network.attempt, { service: "calendar", method: "GET", log: memoryLogger(), sleep: fn })).resolves.toBe(1);
    const tooMany = script([fail(429), ok(2)]);
    await expect(withReadRetries(tooMany.attempt, { service: "calendar", method: "GET", log: memoryLogger(), sleep: fn })).resolves.toBe(2);
  });

  it("never retries a write", async () => {
    for (const method of ["POST", "PATCH", "DELETE"]) {
      const log = memoryLogger();
      const { fn, waits } = fakeSleep();
      const s = script([fail(503), ok("never")]);
      await expect(withReadRetries(s.attempt, { service: "todoist", method, log, sleep: fn })).rejects.toThrow();
      expect(s.tries()).toBe(1);
      expect(waits).toEqual([]);
      expect(log.lines).toEqual([
        expect.objectContaining({ severity: "ERROR", message: "todoist.request_failed", fields: expect.objectContaining({ method, attempts: 1 }) }),
      ]);
    }
  });

  it("retries a write only when the service refused it before writing anything", async () => {
    const log = memoryLogger();
    const { fn, waits } = fakeSleep();
    const s = script([fail(429, { refusedBeforeWriting: true }), ok("added")]);
    await expect(withReadRetries(s.attempt, { service: "calendar", method: "POST", log, sleep: fn })).resolves.toBe("added");
    expect(s.tries()).toBe(2);
    expect(waits).toEqual([500]);
    expect(log.lines.some((l) => l.severity === "ERROR")).toBe(false);
  });

  it("logs a read that failed every try as a warning when asked to", async () => {
    const log = memoryLogger();
    const s = script([fail(503)]);
    await expect(
      withReadRetries(s.attempt, { service: "todoist", method: "GET", log, sleep: fakeSleep().fn, failLevel: "warn" }),
    ).rejects.toThrow();
    expect(log.lines.filter((l) => l.message === "todoist.request_failed").map((l) => l.severity)).toEqual(["WARNING"]);
  });

  it("doesn't retry an error that won't change, such as 400", async () => {
    const { fn, waits } = fakeSleep();
    const s = script([fail(400), ok("never")]);
    await expect(withReadRetries(s.attempt, { service: "todoist", method: "GET", log: memoryLogger(), sleep: fn })).rejects.toThrow();
    expect(s.tries()).toBe(1);
    expect(waits).toEqual([]);
  });

  it("honours Retry-After, but gives up if it asks for too long", async () => {
    const short = fakeSleep();
    const s1 = script([fail(429, { retryAfterMs: 3000 }), ok("x")]);
    await withReadRetries(s1.attempt, { service: "todoist", method: "GET", log: memoryLogger(), sleep: short.fn });
    expect(short.waits).toEqual([3000]);

    const long = fakeSleep();
    const s2 = script([fail(429, { retryAfterMs: 60_000 }), ok("x")]);
    await expect(withReadRetries(s2.attempt, { service: "todoist", method: "GET", log: memoryLogger(), sleep: long.fn })).rejects.toThrow();
    expect(long.waits).toEqual([]);
  });

  it("stops when the caller's time runs out while waiting", async () => {
    const log = memoryLogger();
    const controller = new AbortController();
    const abortingSleep = async (ms: number, signal?: AbortSignal) => {
      controller.abort();
      return sleep(ms, signal);
    };
    const s = script([fail(503), ok("too late")]);
    await expect(
      withReadRetries(s.attempt, { service: "todoist", method: "GET", log, signal: controller.signal, sleep: abortingSleep }),
    ).rejects.toBeInstanceOf(DeadlineError);
    expect(s.tries()).toBe(1);
    expect(log.lines.at(-1)).toMatchObject({ severity: "ERROR", message: "todoist.request_failed", fields: { cutShort: true } });
  });

  it("doesn't start another try once the caller has given up", async () => {
    const controller = new AbortController();
    controller.abort();
    const { fn, waits } = fakeSleep();
    const s = script([fail(503), ok("x")]);
    await expect(
      withReadRetries(s.attempt, { service: "todoist", method: "GET", log: memoryLogger(), signal: controller.signal, sleep: fn }),
    ).rejects.toThrow();
    expect(waits).toEqual([]);
  });
});

/**
 * A fetch that answers each call from a list of statuses, then 200s with
 * `body`. A status can come with its own error body, e.g. Google's reason.
 */
function flakyFetch(statuses: (number | { status: number; json: unknown })[], body: (url: string) => unknown) {
  const calls: { method: string; url: string }[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ method: init?.method ?? "GET", url });
    const next = statuses.shift() ?? 200;
    const { status, json } = typeof next === "number" ? { status: next, json: next === 200 ? body(url) : { error: "nope" } } : next;
    return new Response(JSON.stringify(json), { status });
  }) as typeof fetch;
  return { fn, calls };
}

/**
 * Like flakyFetch, but the first `bad` answers have headers that arrive
 * (ok: true) and then a body that fails: a timeout mid-body, or cut-off JSON.
 */
function badBodyFetch(bad: ("timeout" | "cut-off")[], body: (url: string) => unknown) {
  const calls: { method: string; url: string }[] = [];
  const fn = (async (input: RequestInit | URL | string, init?: RequestInit) => {
    const url = String(input);
    calls.push({ method: init?.method ?? "GET", url });
    const next = bad.shift();
    if (next === "timeout") {
      return { ok: true, status: 200, headers: new Headers(), text: async () => { throw new DOMException("The operation timed out.", "TimeoutError"); } } as unknown as Response;
    }
    if (next === "cut-off") return new Response('{"results": [', { status: 200 });
    return new Response(JSON.stringify(body(url)), { status: 200 });
  }) as typeof fetch;
  return { fn, calls };
}

const instant = { delaysMs: [0, 0], maxRetryAfterMs: 5000 };
const page = (results: unknown[]) => ({ results, next_cursor: null });

describe("TodoistTaskStore retries", () => {
  const lookups = (url: string) =>
    url.includes("/labels")
      ? page([{ id: "l1", name: "Proposed" }])
      : page(["Home", "Kids", "Admin", "Shopping"].map((name, i) => ({ id: `p${i}`, name })));

  it("recovers from a 503 on a read without an ERROR", async () => {
    const log = memoryLogger();
    const { fn, calls } = flakyFetch([503], lookups);
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log, retryPolicy: instant });
    await expect(store.init()).resolves.toBeTruthy();
    expect(calls.length).toBe(3);
    expect(log.lines.some((l) => l.severity === "ERROR")).toBe(false);
    expect(log.lines.some((l) => l.message === "todoist.request_recovered")).toBe(true);
  });

  it("retries a read whose body times out after the headers arrive (#119)", async () => {
    const log = memoryLogger();
    const { fn, calls } = badBodyFetch(["timeout", "cut-off"], lookups);
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log, retryPolicy: instant });
    await expect(store.init()).resolves.toBeTruthy();
    expect(calls.length).toBeGreaterThan(2);
    expect(log.lines.some((l) => l.severity === "ERROR")).toBe(false);
    expect(log.lines.filter((l) => l.message === "todoist.request_retry")).toHaveLength(2);
    expect(log.lines.some((l) => l.message === "todoist.request_recovered")).toBe(true);
  });

  it("logs request_failed when the body keeps failing (#119)", async () => {
    const log = memoryLogger();
    const { fn } = badBodyFetch(["timeout", "timeout", "timeout", "timeout", "timeout", "timeout"], lookups);
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log, retryPolicy: instant });
    await expect(store.init()).rejects.toThrow(/TimeoutError/);
    expect(log.lines.filter((l) => l.message === "todoist.request_failed").length).toBeGreaterThan(0);
  });

  it("only warns when the start-up warm-up fails, and the next request tries again", async () => {
    const log = memoryLogger();
    const { fn } = badBodyFetch(["timeout", "timeout", "timeout", "timeout", "timeout", "timeout"], lookups);
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log, retryPolicy: instant });
    await expect(store.warmUp()).rejects.toThrow(/TimeoutError/);
    expect(log.lines.some((l) => l.message === "todoist.request_failed" && l.severity === "WARNING")).toBe(true);
    expect(log.lines.some((l) => l.severity === "ERROR")).toBe(false);
    await expect(store.init()).resolves.toBeTruthy();
  });

  it("adds a task after Todoist answers 429, which means nothing was written", async () => {
    const { fn, calls } = flakyFetch([], lookups);
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger(), retryPolicy: instant });
    await store.init();
    const limited = flakyFetch([429], () => ({ id: "t1", content: "Milk", project_id: "p3", labels: [], description: "" }));
    (store as unknown as { fetch: typeof fetch }).fetch = limited.fn;
    await store.add({ title: "Milk", dueDate: null, project: "Shopping", about: null, assignee: null, notes: "" }, { proposed: false });
    expect(limited.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  it("adds a task once, even if Todoist answers 503", async () => {
    const { fn, calls } = flakyFetch([], lookups);
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger(), retryPolicy: instant });
    await store.init();
    const before = calls.length;
    const failing = flakyFetch([503, 503, 503], lookups);
    // Swap in a failing fetch for the write only.
    (store as unknown as { fetch: typeof fetch }).fetch = failing.fn;
    await expect(
      store.add({ title: "Milk", dueDate: null, project: "Shopping", about: null, assignee: null, notes: "" }, { proposed: false }),
    ).rejects.toThrow();
    expect(failing.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    expect(calls.length).toBe(before);
  });
});

describe("GoogleCalendarStore retries", () => {
  function calendar(statuses: Parameters<typeof flakyFetch>[0], body: (url: string) => unknown) {
    const log = memoryLogger();
    const { fn, calls } = flakyFetch(statuses, body);
    const store = new GoogleCalendarStore({
      calendarId: "family@group.calendar.google.com",
      getAccessToken: async () => "gtoken",
      timeZone: "Europe/London",
      fetch: fn,
      log,
      retryPolicy: instant,
    });
    return { store, calls, log };
  }

  it("retries listing events after 500s", async () => {
    const { store, calls, log } = calendar([500, 500], () => ({ items: [] }));
    await expect(store.listBetween("2026-11-23", "2026-11-29")).resolves.toEqual([]);
    expect(calls.length).toBe(3);
    expect(log.lines.some((l) => l.severity === "ERROR")).toBe(false);
  });

  it("retries listing events when the body times out after the headers arrive (#119)", async () => {
    const log = memoryLogger();
    const { fn, calls } = badBodyFetch(["timeout", "cut-off"], () => ({ items: [] }));
    const store = new GoogleCalendarStore({
      calendarId: "family@group.calendar.google.com",
      getAccessToken: async () => "gtoken",
      timeZone: "Europe/London",
      fetch: fn,
      log,
      retryPolicy: instant,
    });
    await expect(store.listBetween("2026-11-23", "2026-11-29")).resolves.toEqual([]);
    expect(calls.length).toBe(3);
    expect(log.lines.some((l) => l.severity === "ERROR")).toBe(false);
    expect(log.lines.some((l) => l.message === "calendar.request_recovered")).toBe(true);
  });

  it("logs request_failed when the body keeps failing (#119)", async () => {
    const log = memoryLogger();
    const { fn, calls } = badBodyFetch(["timeout", "timeout", "timeout"], () => ({ items: [] }));
    const store = new GoogleCalendarStore({
      calendarId: "family@group.calendar.google.com",
      getAccessToken: async () => "gtoken",
      timeZone: "Europe/London",
      fetch: fn,
      log,
      retryPolicy: instant,
    });
    await expect(store.listBetween("2026-11-23", "2026-11-29")).rejects.toThrow();
    expect(calls.length).toBe(3);
    expect(log.lines.filter((l) => l.message === "calendar.request_failed")).toHaveLength(1);
  });

  it("treats a deleted event as gone, quietly, with no retries", async () => {
    const { store, calls, log } = calendar([404], () => ({}));
    await expect(store.get("ev1")).resolves.toBeNull();
    expect(calls.length).toBe(1);
    expect(log.lines.filter((l) => l.severity === "ERROR")).toEqual([]);
  });

  const googleError = (status: number, reason: string) => ({ status, json: { error: { code: status, errors: [{ domain: "usageLimits", reason }] } } });
  const created = () => ({ id: "ev1", summary: "PE day", start: { date: "2026-11-27" }, end: { date: "2026-11-28" } });
  const pe = { title: "PE day", date: "2026-11-27", startTime: null, endTime: null, location: null, about: null, details: "" };

  it("adds an event after a 403 that says it was rate limited (#117)", async () => {
    const { store, calls, log } = calendar([googleError(403, "rateLimitExceeded")], created);
    await expect(store.add(pe, { proposed: false })).resolves.toMatchObject({ id: "ev1" });
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(2);
    expect(log.lines.map((l) => l.message)).toEqual(["calendar.rate_limited", "calendar.request_retry", "calendar.request_recovered"]);
    expect(log.lines.find((l) => l.message === "calendar.rate_limited")!.fields).toMatchObject({ status: 403, reason: "rateLimitExceeded" });
    expect(log.lines.some((l) => l.message === "calendar.no_access" || l.severity === "ERROR")).toBe(false);
  });

  it("adds an event after a 429, and after userRateLimitExceeded", async () => {
    for (const first of [429, googleError(403, "userRateLimitExceeded")]) {
      const { store, calls } = calendar([first], created);
      await expect(store.add(pe, { proposed: false })).resolves.toMatchObject({ id: "ev1" });
      expect(calls).toHaveLength(2);
    }
  });

  it("gives up with one ERROR if it stays rate limited", async () => {
    const limited = () => googleError(403, "rateLimitExceeded");
    const { store, calls, log } = calendar([limited(), limited(), limited()], created);
    await expect(store.add(pe, { proposed: false })).rejects.toThrow();
    expect(calls).toHaveLength(3);
    expect(log.lines.filter((l) => l.severity === "ERROR").map((l) => l.message)).toEqual(["calendar.request_failed"]);
  });

  it("doesn't retry a 403 that isn't a rate limit, and logs Google's reason with the sharing hint", async () => {
    const { store, calls, log } = calendar([googleError(403, "forbidden")], created);
    await expect(store.add(pe, { proposed: false })).rejects.toMatchObject({ kind: "no-access" });
    expect(calls).toHaveLength(1);
    const line = log.lines.find((l) => l.message === "calendar.no_access")!;
    expect(line.fields).toMatchObject({ status: 403, reason: "forbidden" });
    expect(String(line.fields?.hint)).toContain("Share the Family calendar");
  });

  it("still never retries an add that failed on the way (it may have been written)", async () => {
    const log = memoryLogger();
    let posts = 0;
    const fn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") posts++;
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const store = new GoogleCalendarStore({
      calendarId: "family@group.calendar.google.com", getAccessToken: async () => "gtoken", timeZone: "Europe/London",
      fetch: fn, log, retryPolicy: instant,
    });
    await expect(store.add(pe, { proposed: false })).rejects.toThrow();
    expect(posts).toBe(1);
    const busy = calendar([503, 503], created);
    await expect(busy.store.add(pe, { proposed: false })).rejects.toThrow();
    expect(busy.calls).toHaveLength(1);
  });

  it("doesn't retry when the calendar isn't shared", async () => {
    const { store, calls, log } = calendar([403], () => ({}));
    await expect(store.listBetween("2026-11-23", "2026-11-29")).rejects.toMatchObject({ kind: "no-access" });
    expect(calls.length).toBe(1);
    expect(log.lines.map((l) => l.message)).toEqual(["calendar.no_access"]);
  });
});

describe("TodoistRestAdmin", () => {
  it("wraps a body that times out as a TodoistAdminError (#119)", async () => {
    const { fn } = badBodyFetch(["timeout"], () => ({}));
    const admin = new TodoistRestAdmin({ token: "tok", fetch: fn });
    await expect(admin.listProjects()).rejects.toBeInstanceOf(TodoistAdminError);
  });
});
