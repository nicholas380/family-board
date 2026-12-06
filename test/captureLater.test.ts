import { describe, expect, it } from "vitest";
import type { ActivityEntry } from "../src/activity/log.js";
import { CaptureLater, SAY } from "../src/capture/later.js";
import { CaptureService, CHAT_HANDED_OFF_REPLY, TIMED_OUT_REPLY, type CaptureOptions, type HandOff } from "../src/capture/service.js";
import type { CaptureExtraction, QuickHeard } from "../src/domain/types.js";
import { CloudTasksQueue } from "../src/integrations/cloudTasks.js";
import { GcsLaterStore, LATER_OBJECT } from "../src/integrations/gcsState.js";
import type { CaptureQueue, Extractor, LaterCaptureJob, LaterRecord, LaterStore, QuickCheck } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { event, extraction, FakeCalendarStore, FakeTaskStore, MONDAY_MORNING, task } from "./fakes.js";

/** In-memory LaterStore, with the same change semantics as the GCS one. */
class MemoryLaterStore implements LaterStore {
  records = new Map<string, LaterRecord>();
  async get(id: string) {
    return this.records.get(id) ?? null;
  }
  async change(id: string, change: (r: LaterRecord | null) => LaterRecord | null) {
    const before = this.records.get(id) ?? null;
    const after = change(before);
    if (after === null || after === before) return before;
    this.records.set(id, after);
    return after;
  }
}

class FakeQueue implements CaptureQueue {
  jobs: LaterCaptureJob[] = [];
  failWith: Error | null = null;
  async enqueue(job: LaterCaptureJob) {
    if (this.failWith) throw this.failWith;
    this.jobs.push(job);
  }
}

/** Answers after `ms` (or never, for Infinity), each call. */
class SlowExtractor implements Extractor {
  calls = 0;
  constructor(
    private readonly result: CaptureExtraction | Error,
    public ms: number,
  ) {}
  async extract(): Promise<CaptureExtraction> {
    this.calls++;
    if (this.ms > 0) await new Promise((r) => setTimeout(r, this.ms));
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
}

const quick = (answer: QuickHeard[] | Error, ms = 0): QuickCheck & { calls: number } => ({
  calls: 0,
  async check() {
    this.calls++;
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    if (answer instanceof Error) throw answer;
    return answer;
  },
});

const SWIMMING_AND_MILK = extraction({
  events: [event({ title: "Swimming", date: "2026-11-28", startTime: "10:00" })],
  tasks: [task({ title: "Milk", project: "Shopping" })],
});

function setup(options: { extractor?: Extractor; quickCheck?: QuickCheck; afterMs?: number } = {}) {
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const store = new MemoryLaterStore();
  const queue = new FakeQueue();
  const log = memoryLogger();
  const activity: ActivityEntry[] = [];
  const extractor = options.extractor ?? new SlowExtractor(SWIMMING_AND_MILK, 300);
  let service: CaptureService;
  const runs: CaptureOptions[] = [];
  const later = new CaptureLater({
    store,
    queue,
    tasks,
    calendar,
    capture: (input, o) => {
      runs.push(o);
      return service.capture(input, o);
    },
    budgetMs: 2000,
    chatBudgetMs: 3000,
    timeZone: "Europe/London",
    activity: { record: async (entries) => void activity.push(...entries) },
    now: () => MONDAY_MORNING,
    log,
    pollMs: 10,
  });
  const handOff: HandOff = {
    afterMs: options.afterMs ?? 50,
    quickCheckByMs: 150,
    quickCheck: options.quickCheck ?? quick([
      { what: "swimming", kind: "event", date: "2026-11-28" },
      { what: "milk", kind: "shopping", date: null },
    ]),
    start: (job, signal) => later.start(job, signal),
    question: (heard) => later.question(heard),
  };
  service = new CaptureService({
    extractor,
    tasks,
    calendar,
    timeZone: "Europe/London",
    now: () => MONDAY_MORNING,
    log,
    budgetMs: 1500,
    writeReserveMs: 300,
    handOff,
    chatHandOff: { afterMs: options.afterMs ?? 50, start: (job, signal) => later.start(job, signal) },
    activity: { record: async (entries) => void activity.push(...entries) },
  });
  const alexa = (text = "add swimming on Saturday at 10 and milk") => service.capture({ text, from: "Alexa", source: "alexa" });
  const chat = (text = "Swimming on Saturday at 10. Oh and we need milk.") => service.capture({ text, from: "Alex", source: "chat" });
  return { tasks, calendar, store, queue, log, activity, later, service, alexa, chat, extractor, runs };
}

describe("Alexa capture: handing a slow one to the background (#143)", () => {
  it("asks about what the quick check heard, saves the words to Needs sorting and queues the capture", async () => {
    const { alexa, tasks, calendar, queue, store } = setup();

    const outcome = await alexa();

    expect(outcome.summary).toBe("I'll add swimming on Saturday to the calendar, and milk to Shopping, OK?");
    expect(outcome.handedOff?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(tasks.tasks.map((t) => t.title)).toEqual(["Sort out: add swimming on Saturday at 10 and milk"]);
    expect(queue.jobs).toEqual([
      { id: outcome.handedOff!.id, text: "add swimming on Saturday at 10 and milk", from: "Alexa", sortingTaskId: tasks.tasks[0]!.id },
    ]);
    expect(store.records.get(outcome.handedOff!.id)?.status).toBe("waiting");

    // The first, slow answer is never written: the background job does the writing.
    await new Promise((r) => setTimeout(r, 400));
    expect(calendar.events).toHaveLength(0);
    expect(tasks.tasks).toHaveLength(1);
  });

  it("answers as usual, with no question, when Claude is quick", async () => {
    const { alexa, queue } = setup({ extractor: new SlowExtractor(SWIMMING_AND_MILK, 0) });
    const outcome = await alexa();
    expect(outcome.handedOff).toBeUndefined();
    expect(outcome.summary).toBe("Added Milk to Shopping, and Swimming to the calendar for Saturday.");
    expect(queue.jobs).toHaveLength(0);
  });

  it("asks a plainer question if the quick check fails or is too slow", async () => {
    expect((await setup({ quickCheck: quick(new Error("api")) }).alexa()).summary).toBe(SAY.neutral);
    expect((await setup({ quickCheck: quick([], 0) }).alexa()).summary).toBe(SAY.neutral);
    expect((await setup({ quickCheck: quick([{ what: "x", kind: "task", date: null }], 1000) }).alexa()).summary).toBe(SAY.neutral);
  });

  it("names at most three things, and days as the readback does", async () => {
    const { later } = setup();
    expect(
      later.question([
        { what: "dentist", kind: "event", date: "2026-11-23" },
        { what: "book the vet", kind: "task", date: "2026-11-24" },
        { what: "bread", kind: "shopping", date: "2026-11-24" },
        { what: "eggs", kind: "shopping", date: null },
      ]),
    ).toBe("I'll add dentist today to the calendar, book the vet tomorrow to your tasks, bread to Shopping, and one more thing, OK?");
    expect(later.question([{ what: "party <b>{now}</b>", kind: "event", date: null }])).toBe("I'll add party b now /b to the calendar, OK?");
    // An event over several days (#228) says its first and last.
    expect(later.question([{ what: "visitors", kind: "event", date: "2026-11-27", lastDate: "2026-11-29" }])).toBe(
      "I'll add visitors from Friday until Sunday to the calendar, OK?",
    );
  });

  it("if it can't be queued, the words in Needs sorting are the result, and Alexa says it ran out of time", async () => {
    const { alexa, queue, tasks, log } = setup();
    queue.failWith = new Error("503");
    const outcome = await alexa();
    expect(outcome.handedOff).toBeUndefined();
    expect(outcome.summary).toBe(TIMED_OUT_REPLY);
    expect(tasks.tasks).toHaveLength(1);
    expect(log.lines.some((l) => l.message === "capture.hand_off_failed")).toBe(true);
  });

  it("other sources never hand off", async () => {
    const { service, queue } = setup();
    const outcome = await service.capture({ text: "add swimming on Saturday", from: "Sam", source: "siri" });
    expect(outcome.handedOff).toBeUndefined();
    expect(queue.jobs).toHaveLength(0);
  });
});

describe("ChatGPT capture: handing a slow one to the background (#183)", () => {
  it("saves the words to Needs sorting, queues the capture as chat, and says it's still sorting", async () => {
    const { chat, tasks, queue, store, activity } = setup();

    const outcome = await chat();

    expect(outcome.summary).toBe(CHAT_HANDED_OFF_REPLY);
    expect(outcome.handedOff?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(tasks.tasks.map((t) => t.title)).toEqual(["Sort out: Swimming on Saturday at 10. Oh and we need milk."]);
    expect(queue.jobs).toEqual([
      {
        id: outcome.handedOff!.id,
        text: "Swimming on Saturday at 10. Oh and we need milk.",
        from: "Alex",
        sortingTaskId: tasks.tasks[0]!.id,
        source: "chat",
      },
    ]);
    expect(store.records.get(outcome.handedOff!.id)?.status).toBe("waiting");
    expect(activity.map((a) => a.source)).toEqual([{ type: "chat", label: "Sent by Alex from ChatGPT" }]);
  });

  it("answers with everything saved, and no hand-off, when Claude is quick", async () => {
    const { chat, queue, activity } = setup({ extractor: new SlowExtractor(SWIMMING_AND_MILK, 0) });
    const outcome = await chat();
    expect(outcome.handedOff).toBeUndefined();
    expect(outcome.saved?.map((s) => s.title)).toEqual(["Milk", "Swimming"]);
    expect(queue.jobs).toHaveLength(0);
    expect(new Set(activity.map((a) => a.source.label))).toEqual(new Set(["Sent by Alex from ChatGPT"]));
  });

  it("the background job runs it as chat, with ChatGPT's longer budget, and takes the words out of Needs sorting", async () => {
    const { chat, later, queue, tasks, calendar, runs, activity } = setup();
    await chat();
    activity.length = 0;

    expect(await later.run(queue.jobs[0]!)).toBe("done");

    expect(runs).toEqual([{ budgetMs: 3000, background: true }]);
    expect(calendar.events.map((e) => e.title)).toEqual(["Swimming"]);
    expect(tasks.tasks.map((t) => t.title)).toEqual(["Milk"]);
    expect(tasks.deleted).toHaveLength(1);
    expect(new Set(activity.map((a) => a.source.type))).toEqual(new Set(["chat"]));
  });

  it("a capture from Claude (#190) is queued as from Claude, and its items say so", async () => {
    const { service, later, queue, tasks, calendar, activity } = setup();
    await service.capture({ text: "Swimming on Saturday at 10. Oh and we need milk.", from: "Sam", source: "chat", via: "Claude" });
    expect(queue.jobs[0]).toMatchObject({ source: "chat", via: "Claude" });
    expect(activity.map((a) => a.source)).toEqual([{ type: "chat", label: "Sent by Sam from Claude" }]);
    activity.length = 0;

    expect(await later.run(queue.jobs[0]!)).toBe("done");

    expect(calendar.events[0]!.details).toContain("Sent by Sam from Claude");
    expect(tasks.tasks[0]!.notes).toContain("Sent by Sam from Claude");
    expect(new Set(activity.map((a) => a.source.label))).toEqual(new Set(["Sent by Sam from Claude"]));
  });

  it("a ChatGPT capture's job doesn't say via", async () => {
    const { chat, queue } = setup();
    await chat();
    expect(queue.jobs[0]).not.toHaveProperty("via");
  });

  it("a job with no source is still Alexa's, with Alexa's budget", async () => {
    const { alexa, later, queue, runs } = setup();
    await alexa();
    expect(queue.jobs[0]!.source).toBeUndefined();
    await later.run(queue.jobs[0]!);
    expect(runs).toEqual([{ budgetMs: 2000, background: true }]);
  });
});

describe("the background job", () => {
  it("saves what was said, takes the words out of Needs sorting, and keeps the readback for 'yes'", async () => {
    const { alexa, later, queue, store, tasks, calendar } = setup();
    const { handedOff } = await alexa();

    expect(await later.run(queue.jobs[0]!)).toBe("done");

    expect(calendar.events.map((e) => e.title)).toEqual(["Swimming"]);
    expect(tasks.tasks.map((t) => t.title)).toEqual(["Milk"]);
    expect(tasks.deleted).toHaveLength(1);
    const record = store.records.get(handedOff!.id)!;
    expect(record.summary).toBe("Added Milk to Shopping, and Swimming to the calendar for Saturday.");
    expect(record.items).toEqual([
      { kind: "task", id: tasks.tasks[0]!.id },
      { kind: "event", id: calendar.events[0]!.id },
    ]);
    expect(await later.waitFor(handedOff!.id, Date.now() + 100)).toEqual({ kind: "done", summary: record.summary });
  });

  it("runs each capture once: a repeat delivery does nothing", async () => {
    const { alexa, later, queue, calendar } = setup();
    await alexa();
    await later.run(queue.jobs[0]!);
    expect(await later.run(queue.jobs[0]!)).toBe("skipped");
    expect(calendar.events).toHaveLength(1);
  });

  it("if Claude still can't help, the words stay in Needs sorting and nothing more is saved", async () => {
    const extractor = new SlowExtractor(new Error("api"), 300);
    const { alexa, later, queue, tasks } = setup({ extractor });
    const { handedOff } = await alexa();
    expect(await later.run(queue.jobs[0]!)).toBe("failed");
    expect(tasks.tasks.map((t) => t.title)).toEqual(["Sort out: add swimming on Saturday at 10 and milk"]);
    expect(await later.waitFor(handedOff!.id, Date.now() + 100)).toEqual({ kind: "failed" });
  });

  it("'yes' before it's done waits for it, and says it's still going if it runs out of time", async () => {
    const { alexa, later, queue } = setup();
    const { handedOff } = await alexa();
    expect(await later.waitFor(handedOff!.id, Date.now() + 50)).toEqual({ kind: "still-going" });

    const waiting = later.waitFor(handedOff!.id, Date.now() + 2000);
    await later.run(queue.jobs[0]!);
    expect((await waiting).kind).toBe("done");
  });
});

describe("'no' (#143)", () => {
  it("after it's done: takes off everything it added, and records that for the Inbox", async () => {
    const { alexa, later, queue, store, tasks, calendar, activity } = setup();
    const { handedOff } = await alexa();
    await later.run(queue.jobs[0]!);

    await later.cancel(handedOff!.id);

    expect(calendar.events).toHaveLength(0);
    expect(tasks.tasks).toHaveLength(0);
    expect(store.records.get(handedOff!.id)?.status).toBe("removed");
    expect(activity.filter((a) => a.action === "dismissed").map((a) => a.item.title).sort()).toEqual(["Milk", "Swimming"]);
    expect(await later.waitFor(handedOff!.id, Date.now() + 50)).toEqual({ kind: "gone" });
  });

  it("before the job starts: the job then takes the words out of Needs sorting and saves nothing", async () => {
    const { alexa, later, queue, tasks, calendar } = setup();
    const { handedOff } = await alexa();
    await later.cancel(handedOff!.id);

    expect(await later.run(queue.jobs[0]!)).toBe("removed");
    expect(tasks.tasks).toHaveLength(0);
    expect(calendar.events).toHaveLength(0);
  });

  it("while the job is running: it takes off what it added when it finishes", async () => {
    const { alexa, later, queue, tasks, calendar, store } = setup();
    const { handedOff } = await alexa();
    const running = later.run(queue.jobs[0]!);
    await new Promise((r) => setTimeout(r, 50));
    expect(store.records.get(handedOff!.id)?.status).toBe("running");
    await later.cancel(handedOff!.id);

    expect(await running).toBe("removed");
    expect(tasks.tasks).toHaveLength(0);
    expect(calendar.events).toHaveLength(0);
  });

  it("after it failed: takes the words out of Needs sorting", async () => {
    const { alexa, later, queue, tasks } = setup({ extractor: new SlowExtractor(new Error("api"), 300) });
    const { handedOff } = await alexa();
    await later.run(queue.jobs[0]!);
    await later.cancel(handedOff!.id);
    expect(tasks.tasks).toHaveLength(0);
  });

  it("never takes off something a person made, even if its ID is in the record", async () => {
    const { later, store, tasks, log } = setup();
    const theirs = tasks.addByPerson({ title: "Theirs", dueDate: null, project: "Admin", about: null, assignee: null, notes: "" });
    store.records.set("00000000-0000-4000-8000-000000000000", {
      status: "done", createdAt: MONDAY_MORNING.toISOString(), sortingTaskId: null, summary: "x", items: [{ kind: "task", id: theirs.id }],
    });
    await later.cancel("00000000-0000-4000-8000-000000000000");
    expect(tasks.tasks).toHaveLength(1);
    expect(log.lines.some((l) => l.message === "capture_later.not_ours")).toBe(true);
  });
});

describe("GcsLaterStore", () => {
  /** One GCS object with generations, and an optional clash on the first save. */
  function fakeGcs(options: { clashOnce?: boolean } = {}) {
    let body: string | null = null;
    let generation = 0;
    let clash = options.clashOnce ?? false;
    const fetch = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      if (!init?.method || init.method === "GET") {
        expect(decodeURIComponent(u.pathname)).toContain(LATER_OBJECT);
        if (body === null) return new Response("", { status: 404 });
        return new Response(body, { headers: { "x-goog-generation": String(generation) } });
      }
      if (clash) {
        clash = false;
        generation++;
        return new Response("", { status: 412 });
      }
      if (u.searchParams.get("ifGenerationMatch") !== String(body === null ? 0 : generation)) return new Response("", { status: 412 });
      body = String(init.body);
      generation++;
      return new Response(JSON.stringify({ generation: String(generation) }));
    }) as typeof globalThis.fetch;
    return { fetch, read: () => (body ? JSON.parse(body) : null) };
  }
  const record = (createdAt: string): LaterRecord => ({ status: "waiting", createdAt, sortingTaskId: null, summary: null, items: [] });

  it("saves, reads, tries again after a clash, and drops records over an hour old", async () => {
    const gcs = fakeGcs({ clashOnce: true });
    const store = new GcsLaterStore({ bucket: "b", getAccessToken: async () => "t", fetch: gcs.fetch, now: () => MONDAY_MORNING });
    await store.change("old", () => record("2026-11-23T07:00:00Z"));
    await store.change("new", () => record("2026-11-23T08:59:00Z"));
    expect(Object.keys(gcs.read().captures)).toEqual(["new"]);
    expect((await store.get("new"))?.status).toBe("waiting");
    expect(await store.get("missing")).toBeNull();
  });
});

describe("CloudTasksQueue", () => {
  it("posts the job to /jobs/capture with an OIDC token for the scheduler's account", async () => {
    const sent: { url: string; body: unknown }[] = [];
    const queue = new CloudTasksQueue({
      queue: "projects/p/locations/europe-west2/queues/alexa-capture",
      serviceUrl: "https://family-board.example.run.app/",
      serviceAccountEmail: "scheduler@p.iam.gserviceaccount.com",
      getAccessToken: async () => "t",
      fetch: (async (url: string, init?: RequestInit) => {
        sent.push({ url, body: JSON.parse(String(init!.body)) });
        return new Response("{}");
      }) as typeof fetch,
    });
    const job = { id: "00000000-0000-4000-8000-000000000000", text: "add swimming", from: "Alexa", sortingTaskId: "t1" };
    await queue.enqueue(job);

    expect(sent[0]!.url).toBe("https://cloudtasks.googleapis.com/v2/projects/p/locations/europe-west2/queues/alexa-capture/tasks");
    const http = (sent[0]!.body as { task: { httpRequest: Record<string, unknown> } }).task.httpRequest;
    expect(http.url).toBe("https://family-board.example.run.app/jobs/capture");
    expect(http.oidcToken).toEqual({ serviceAccountEmail: "scheduler@p.iam.gserviceaccount.com", audience: "https://family-board.example.run.app/" });
    expect(JSON.parse(Buffer.from(String(http.body), "base64").toString())).toEqual(job);
  });

  it("throws when Cloud Tasks refuses", async () => {
    const queue = new CloudTasksQueue({
      queue: "projects/p/locations/l/queues/q",
      serviceUrl: "https://x",
      serviceAccountEmail: "s@x",
      getAccessToken: async () => "t",
      fetch: (async () => new Response("", { status: 403 })) as typeof fetch,
    });
    await expect(queue.enqueue({ id: "i", text: "t", from: "Alexa", sortingTaskId: null })).rejects.toThrow("403");
  });
});
