import { describe, expect, it } from "vitest";
import {
  ActivityFileSchema,
  ActivityLog,
  DETAILS_MAX,
  KEEP_DAYS,
  MAX_RECORDS,
  type ActivityEntry,
  type ActivityRecord,
} from "../src/activity/log.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardStateService, emptyBoardState, type BoardState } from "../src/board/state.js";
import { CaptureService } from "../src/capture/service.js";
import type { EmailExtraction } from "../src/domain/types.js";
import { EmailJob, MAX_FAILURES } from "../src/email/job.js";
import { ExtractionError, type Extractor } from "../src/integrations/types.js";
import type { VersionedStore } from "../src/integrations/versioned.js";
import { memoryLogger } from "../src/log.js";
import { ShareService } from "../src/share/service.js";
import { email, FakeEmailExtractor, FakeGmail, FakeProcessedStore } from "./emailFakes.js";
import { event, extraction, FakeCalendarStore, FakeExtractor, FakeTaskStore, fixedRules, task } from "./fakes.js";

const NOW = new Date("2026-11-23T09:00:00Z");
const NO_CHANGES = { title: null, date: null, startTime: null, endTime: null, location: null, details: null, dueDate: null };

/** The activity file in memory, like GcsJsonObject: refuses a save whose generation is stale. */
class MemoryObject<T> implements VersionedStore<T> {
  generation = 1;
  saves = 0;
  /** Successful saves. */
  writes = 0;
  /** Makes every load wait this long, or never finish (Infinity). */
  delayMs = 0;
  failWith: Error | null = null;
  constructor(public value: T) {}

  async load() {
    if (this.failWith) throw this.failWith;
    if (this.delayMs === Infinity) await new Promise(() => {});
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    await Promise.resolve();
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: T, generation: string) {
    this.saves++;
    await Promise.resolve();
    if (generation !== String(this.generation)) return null;
    // As GCS would: the file goes through JSON, and is read back through the schema.
    this.value = structuredClone(value);
    this.generation++;
    this.writes++;
    return String(this.generation);
  }
}

function activityLog(options: { now?: () => Date } = {}) {
  const store = new MemoryObject<ActivityRecord[]>([]);
  const log = memoryLogger();
  let n = 0;
  const activity = new ActivityLog({ store, log, now: options.now ?? (() => NOW), newId: () => `a${++n}` });
  return { store, log, activity, records: () => ActivityFileSchema.parse(store.value) };
}

/** Everything a test's log lines said, to check nothing private got in. */
const allLogs = (...logs: ReturnType<typeof memoryLogger>[]) => JSON.stringify(logs.flatMap((l) => l.lines));

describe("activity log: voice and Alexa", () => {
  function setup(extractor: Extractor, overrides: { budgetMs?: number; writeReserveMs?: number } = {}) {
    const a = activityLog();
    const tasks = new FakeTaskStore();
    const calendar = new FakeCalendarStore();
    const log = memoryLogger();
    const service = new CaptureService({
      extractor, tasks, calendar, timeZone: "Europe/London", now: () => NOW, log, activity: a.activity, ...overrides,
    });
    return { ...a, tasks, calendar, captureLog: log, service };
  }

  it("records each item from one capture, in one write, with where it went and who said it", async () => {
    const { service, store, records, log, captureLog } = setup(
      new FakeExtractor(
        extraction({
          events: [event({ title: "Jo's nativity", date: "2026-12-08", startTime: "18:00", endTime: "19:00" })],
          tasks: [
            task({ title: "Costume for Jo", dueDate: "2026-12-07", inferred: true, rule: "costume the day before", forEvent: 0 }),
            task({ title: "Milk", project: "Shopping" }),
          ],
        }),
      ),
    );

    await service.capture({ text: "nativity on the 8th at six, and milk", from: "Sam", source: "alexa" });

    expect(store.writes).toBe(1);
    const list = records();
    expect(list).toHaveLength(3);
    expect(list).toContainEqual({
      id: expect.any(String),
      at: NOW.toISOString(),
      action: "added",
      item: { kind: "event", id: "e1", title: "Jo's nativity" },
      where: { date: "2026-12-08", time: "18:00", endTime: "19:00" },
      source: { type: "alexa", label: "Said by Sam" },
    });
    expect(list).toContainEqual(expect.objectContaining({
      action: "added",
      item: { kind: "task", id: expect.any(String), title: "Costume for Jo", forEventId: "e1" },
      where: { project: "Kids", due: "2026-12-07" },
    }));
    expect(list).toContainEqual(expect.objectContaining({
      action: "added",
      item: { kind: "task", id: expect.any(String), title: "Milk" },
      where: { project: "Shopping" },
    }));
    expect(new Set(list.map((r) => r.id)).size).toBe(3);
    expect(log.lines).toContainEqual({ severity: "INFO", message: "activity.written", fields: { count: 3, ms: expect.any(Number) } });
    expect(allLogs(log, captureLog)).not.toMatch(/nativity|Costume|Milk/);
  });

  it("records Siri as voice, and guesses as proposed", async () => {
    const { service, records } = setup(
      new FakeExtractor(extraction({ events: [event({ title: "Swimming", date: "2026-11-26", startTime: "18:00", assumed: "6 read as 6pm" })] })),
    );
    await service.capture({ text: "swimming thursday at 6", from: "Alex", source: "siri" });
    expect(records()).toEqual([
      expect.objectContaining({ action: "proposed", source: { type: "voice", label: "Said by Alex" } }),
    ]);
  });

  it("records the Sort out task when Claude couldn't help", async () => {
    const { service, records } = setup(new FakeExtractor(new ExtractionError("timeout")));
    await service.capture({ text: "something about Jo's teeth", from: "Sam", source: "siri" });
    expect(records()).toEqual([
      expect.objectContaining({ action: "proposed", item: expect.objectContaining({ kind: "task" }), where: { project: "Admin" } }),
    ]);
  });

  it("records an event the calendar refused as the Proposed task it was saved as", async () => {
    const { service, calendar, records } = setup(new FakeExtractor(extraction({ events: [event({ title: "Dentist" })] })));
    calendar.failWith = new Error("calendar down");
    await service.capture({ text: "dentist friday", from: "Sam", source: "alexa" });
    expect(records()).toEqual([
      expect.objectContaining({ action: "proposed", item: expect.objectContaining({ kind: "task", id: "t1" }), where: { project: "Admin" } }),
    ]);
  });

  it("doesn't hold up the reply when the log is slow: drops the records and logs a WARNING", async () => {
    const { service, store, log, tasks } = setup(new FakeExtractor(extraction({ tasks: [task({ title: "Jo's library book" })] })));
    store.delayMs = Infinity;
    const started = Date.now();
    const { summary } = await service.capture({ text: "library book", from: "Sam", source: "alexa" });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(summary).toContain("Added Jo's library book");
    expect(tasks.tasks).toHaveLength(1);
    expect(log.lines).toContainEqual({
      severity: "WARNING",
      message: "activity.write_failed",
      fields: { count: 1, error: "TimeoutError", ms: expect.any(Number) },
    });
    expect(allLogs(log)).not.toContain("library");
  });

  it("never waits past the capture's own deadline", async () => {
    const { service, store, log } = setup(
      new FakeExtractor(extraction({ tasks: [task({ title: "Book" })] })),
      { budgetMs: 200, writeReserveMs: 100 },
    );
    store.delayMs = Infinity;
    const started = Date.now();
    await service.capture({ text: "book", from: "Sam", source: "alexa" });
    expect(Date.now() - started).toBeLessThan(400);
    expect(log.lines.map((l) => l.message)).toContain("activity.write_failed");
  });

  it("a log that fails doesn't fail the capture", async () => {
    const { service, store, log } = setup(new FakeExtractor(extraction({ tasks: [task({ title: "Book" })] })));
    store.failWith = Object.assign(new Error("Jo's secret in an error"), { name: "GcsError", status: 503 });
    const { summary } = await service.capture({ text: "book", from: "Sam", source: "alexa" });
    expect(summary).toContain("Added Book");
    expect(log.lines).toContainEqual(expect.objectContaining({
      severity: "WARNING", message: "activity.write_failed", fields: expect.objectContaining({ count: 1, error: "GcsError (503)" }),
    }));
    expect(allLogs(log)).not.toContain("secret");
  });
});

describe("activity log: shared files", () => {
  function setup(answer: () => ReturnType<typeof extraction> | Promise<ReturnType<typeof extraction>>) {
    const a = activityLog();
    const tasks = new FakeTaskStore();
    const calendar = new FakeCalendarStore();
    const log = memoryLogger();
    const service = new ShareService({
      extractor: { extract: async () => answer() },
      tasks, calendar, rules: fixedRules(""), timeZone: "Europe/London", now: () => NOW, log, activity: a.activity,
    });
    const share = () => service.share({ kind: "pdf", mediaType: "application/pdf", bytes: new Uint8Array(10), note: null, from: "Sam" });
    return { ...a, service, share, shareLog: log };
  }

  it("records each item in one write, labelled with who shared what", async () => {
    const { share, store, records, log, shareLog } = setup(() =>
      extraction({
        events: [event({ title: "Robin's nursery photos", date: "2026-12-01" })],
        tasks: [task({ title: "Pay for photos", inferred: true }), task({ title: "Sign the form", dueDate: "2026-11-30" })],
      }),
    );
    await share();
    expect(store.writes).toBe(1);
    expect(records().map((r) => [r.action, r.item.title, r.source])).toEqual([
      ["added", "Robin's nursery photos", { type: "share", label: "Shared by Sam (PDF)" }],
      ["proposed", "Pay for photos", { type: "share", label: "Shared by Sam (PDF)" }],
      ["added", "Sign the form", { type: "share", label: "Shared by Sam (PDF)" }],
    ]);
    expect(allLogs(log, shareLog)).not.toMatch(/Robin|photos|Sign the form/);
  });

  it("records the Sort out task when the file couldn't be read", async () => {
    const { share, records } = setup(() => {
      throw new ExtractionError("api");
    });
    await share();
    expect(records()).toEqual([expect.objectContaining({ action: "proposed", where: { project: "Admin" } })]);
  });
});

describe("activity log: the email job", () => {
  async function setup(
    answer: (refs: Map<string, string>) => Partial<EmailExtraction>,
    options: { failures?: number; failGet?: boolean } = {},
  ) {
    const a = activityLog();
    const tasks = new FakeTaskStore();
    const calendar = new FakeCalendarStore();
    const disco = await calendar.add(
      event({ title: "Christmas disco", date: "2026-12-03", startTime: "18:00", endTime: "19:30", details: "£3 entry." }),
      { proposed: false },
    );
    const money = await tasks.add(task({ title: "£3 for disco", dueDate: "2026-12-02" }), { proposed: false, forEventId: disco.id });
    const pe = await tasks.add(task({ title: "Pack PE bag", dueDate: "2026-11-26" }), { proposed: false });
    const gmail = new FakeGmail([email({ subject: "Jo's class news" })]);
    if (options.failGet) gmail.failGet.add("msg-1");
    const state = new FakeProcessedStore(
      options.failures ? { processed: {}, failures: { "msg-1": { count: options.failures, lastAt: NOW.toISOString() } } } : undefined,
    );
    const log = memoryLogger();
    const job = new EmailJob({
      gmail,
      state,
      extractor: new FakeEmailExtractor((req) => answer(new Map(req.existing.map((e) => [e.title, e.ref])))),
      tasks, calendar,
      rules: fixedRules("Trusted senders: school.example.sch.uk"),
      timeZone: "Europe/London",
      maxPerRun: 10,
      now: () => NOW,
      log,
      activity: a.activity,
    });
    await job.run();
    return { ...a, job, jobLog: log, disco, money, pe };
  }

  it("records what an email added, labelled with its subject, in one write", async () => {
    const { store, records } = await setup(() => ({
      events: [event({ title: "Sports day", date: "2026-12-10" })],
      tasks: [task({ title: "Sun cream", inferred: true, forEvent: 0 }), task({ title: "Reply slip", dueDate: "2026-11-27" })],
    }));
    expect(store.writes).toBe(1);
    expect(records().map((r) => [r.action, r.item.title, r.source])).toEqual([
      ["added", "Sports day", { type: "email", label: "Jo's class news" }],
      ["proposed", "Sun cream", { type: "email", label: "Jo's class news" }],
      ["added", "Reply slip", { type: "email", label: "Jo's class news" }],
    ]);
  });

  it("records an update with each field's from and to, the reason, and the prep task that moved with it", async () => {
    const { store, records, disco, money } = await setup((refs) => ({
      updates: [{
        ref: refs.get("Christmas disco")!,
        changes: { ...NO_CHANGES, date: "2026-12-04", startTime: "17:30", details: "x".repeat(300) },
        reason: "The hall is booked on Thursday.\nMore text.",
      }],
    }));
    expect(store.writes).toBe(1);
    const [eventRecord, taskRecord] = records();
    expect(eventRecord).toMatchObject({
      action: "changed",
      item: { kind: "event", id: disco.id, title: "Christmas disco" },
      where: { date: "2026-12-04", time: "17:30", endTime: "19:30" },
      source: { type: "email", label: "Jo's class news" },
      change: {
        date: { from: "2026-12-03", to: "2026-12-04" },
        startTime: { from: "18:00", to: "17:30" },
        details: { from: "£3 entry." },
      },
      reason: "The hall is booked on Thursday.",
    });
    expect(Object.keys(eventRecord!.change!).sort()).toEqual(["date", "details", "startTime"]);
    expect(eventRecord!.change!.details!.to).toHaveLength(DETAILS_MAX);
    expect(taskRecord).toMatchObject({
      action: "changed",
      item: { kind: "task", id: money.id, forEventId: disco.id },
      where: { project: "Kids", due: "2026-12-03" },
      change: { dueDate: { from: "2026-12-02", to: "2026-12-03" } },
    });
  });

  it("records a task's new title and due date", async () => {
    const { records, pe } = await setup((refs) => ({
      updates: [{ ref: refs.get("Pack PE bag")!, changes: { ...NO_CHANGES, title: "Pack swimming bag", dueDate: "2026-11-27" }, reason: "Swimming instead." }],
    }));
    expect(records()).toEqual([expect.objectContaining({
      action: "changed",
      item: { kind: "task", id: pe.id, title: "Pack swimming bag" },
      change: { title: { from: "Pack PE bag", to: "Pack swimming bag" }, dueDate: { from: "2026-11-26", to: "2026-11-27" } },
      reason: "Swimming instead.",
    })]);
  });

  it("records a cancelled event and the prep task completed with it", async () => {
    const { records, disco, money } = await setup((refs) => ({
      cancellations: [{ ref: refs.get("Christmas disco")!, reason: "Not enough volunteers." }],
    }));
    expect(records()).toEqual([
      expect.objectContaining({ action: "cancelled", item: { kind: "event", id: disco.id, title: "Cancelled: Christmas disco" }, reason: "Not enough volunteers." }),
      expect.objectContaining({ action: "cancelled", item: { kind: "task", id: money.id, title: "£3 for disco", forEventId: disco.id } }),
    ]);
  });

  it("records a Check task as proposed when an email can't change something", async () => {
    const { records } = await setup(() => ({
      cancellations: [{ ref: "E99", reason: "Off." }],
    }));
    expect(records()).toEqual([expect.objectContaining({ action: "proposed", where: { project: "Admin" } })]);
  });

  it("records gave_up for the Sort out task after the last failure", async () => {
    const { records, jobLog, log } = await setup(() => ({}), { failures: MAX_FAILURES - 1, failGet: true });
    expect(records()).toEqual([expect.objectContaining({
      action: "gave_up",
      item: expect.objectContaining({ kind: "task" }),
      where: { project: "Admin" },
      source: { type: "email", label: "Gmail message msg-1" },
    })]);
    expect(allLogs(jobLog, log)).not.toMatch(/Jo|class news/);
  });

  it("writes nothing for an email that added nothing", async () => {
    const { store } = await setup(() => ({}));
    expect(store.saves).toBe(0);
  });

  it("logs no subject, title or reason", async () => {
    const { jobLog, log } = await setup((refs) => ({
      events: [event({ title: "Jo's sports day" })],
      updates: [{ ref: refs.get("Pack PE bag")!, changes: { ...NO_CHANGES, title: "Pack Jo's kit" }, reason: "Jo's teacher asked." }],
    }));
    expect(allLogs(jobLog, log)).not.toMatch(/Jo|class news|PE bag/);
  });
});

describe("activity log: the board", () => {
  class MemoryBoardState extends MemoryObject<BoardState> {}

  async function setup() {
    const a = activityLog();
    const tasks = new FakeTaskStore();
    const calendar = new FakeCalendarStore();
    const log = memoryLogger();
    const actions = new BoardActions({
      tasks, calendar, state: new BoardStateService(new MemoryBoardState(emptyBoardState()), () => NOW),
      log, onChange: () => {}, now: () => NOW, timeZone: "Europe/London", activity: a.activity,
    });
    return { ...a, tasks, calendar, actions, boardLog: log };
  }

  it("records Confirm and Dismiss with the screen's name", async () => {
    const { tasks, calendar, actions, records, boardLog, log } = await setup();
    const t = await tasks.add(task({ title: "Jo's costume", dueDate: "2026-12-07" }), { proposed: true });
    const e = await calendar.add(event({ title: "Carols", date: "2026-12-14", startTime: "18:00" }), { proposed: true });
    const d = await tasks.add(task({ title: "Bake for the fair" }), { proposed: true });
    const de = await calendar.add(event({ title: "Fair", date: "2026-12-12" }), { proposed: true });

    expect(await actions.run("confirm", "task", t.id, "Kitchen")).toBe("done");
    expect(await actions.run("confirm", "event", e.id, "Kitchen")).toBe("done");
    expect(await actions.run("dismiss", "task", d.id, "Hall")).toBe("done");
    expect(await actions.run("dismiss", "event", de.id, "Hall")).toBe("done");

    expect(records().map((r) => [r.action, r.item.kind, r.item.id, r.source])).toEqual([
      ["confirmed", "task", t.id, { type: "board", label: "Kitchen" }],
      ["confirmed", "event", e.id, { type: "board", label: "Kitchen" }],
      ["dismissed", "task", d.id, { type: "board", label: "Hall" }],
      ["dismissed", "event", de.id, { type: "board", label: "Hall" }],
    ]);
    expect(records()[1]).toMatchObject({ where: { date: "2026-12-14", time: "18:00" } });
    expect(allLogs(boardLog, log)).not.toMatch(/costume|Carols|Bake|Fair/);
  });

  it("doesn't record ticks, notes, claims or Shopping", async () => {
    const { tasks, actions, store } = await setup();
    const t = await tasks.add(task({ title: "Bins" }), { proposed: false });
    const s = await tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    await actions.run("claim", "task", t.id, "Kitchen", { name: "Sam" });
    await actions.run("note", "task", t.id, "Kitchen", { text: "Blue bin" });
    await actions.run("complete", "task", t.id, "Kitchen");
    await actions.run("delete", "task", s.id, "Kitchen");
    await actions.addShopping("Eggs", "Kitchen");
    expect(store.saves).toBe(0);
  });

  it("records a changed or released claim, with no title in the board's own logs; the first claim isn't recorded", async () => {
    const { tasks, actions, records, boardLog } = await setup();
    const t = await tasks.add(task({ title: "Bins 4471" }), { proposed: false });
    await actions.run("claim", "task", t.id, "Kitchen", { name: "Sam" });
    expect(records()).toHaveLength(0);
    await actions.run("claim", "task", t.id, "Kitchen", { name: "Alex" });
    await actions.run("claim", "task", t.id, "Kitchen", { release: true });
    expect(records().map((r) => [r.action, r.reason, r.source])).toEqual([
      ["claim_changed", "Claim changed on the board", { type: "board", label: "Kitchen" }],
      ["claim_changed", "Claim changed on the board", { type: "board", label: "Kitchen" }],
    ]);
    expect(JSON.stringify(boardLog.lines)).not.toContain("4471");
  });

  it("a log failure doesn't fail the action", async () => {
    const { tasks, actions, store, log } = await setup();
    const t = await tasks.add(task({ title: "Costume" }), { proposed: true });
    store.failWith = new Error("down");
    expect(await actions.run("confirm", "task", t.id, "Kitchen")).toBe("done");
    expect(log.lines.map((l) => [l.severity, l.message])).toContainEqual(["WARNING", "activity.write_failed"]);
  });
});

describe("activity log: storage", () => {
  const entry = (title: string): ActivityEntry => ({
    action: "added",
    item: { kind: "task", id: title, title },
    where: { project: "Home" },
    source: { type: "voice", label: "Said by Sam" },
  });

  it("drops records older than 14 days on every write", async () => {
    const clock = { now: new Date("2026-11-01T09:00:00Z") };
    const { activity, records } = activityLog({ now: () => clock.now });
    await activity.append([entry("old")]);
    clock.now = new Date(clock.now.getTime() + (KEEP_DAYS - 1) * 86_400_000);
    await activity.append([entry("middle")]);
    clock.now = new Date(clock.now.getTime() + 2 * 86_400_000);
    await activity.append([entry("new")]);
    expect(records().map((r) => r.item.title)).toEqual(["middle", "new"]);
  });

  it("keeps at most 500 records, newest kept", async () => {
    const { activity, records } = activityLog();
    await activity.append(Array.from({ length: MAX_RECORDS - 10 }, (_, i) => entry(`first-${i}`)));
    await activity.append(Array.from({ length: 20 }, (_, i) => entry(`second-${i}`)));
    const list = records();
    expect(list).toHaveLength(MAX_RECORDS);
    expect(list[0]!.item.title).toBe("first-10");
    expect(list.at(-1)!.item.title).toBe("second-19");
  });

  it("two writers at once both keep their records (the second retries after a conflict)", async () => {
    const { activity, store, records } = activityLog();
    await Promise.all([activity.append([entry("from voice")]), activity.append([entry("from email")])]);
    expect(records().map((r) => r.item.title).sort()).toEqual(["from email", "from voice"]);
    expect(store.saves).toBe(3);
    expect(store.writes).toBe(2);
  });

  it("lists newest first, from a time, up to a limit", async () => {
    const clock = { now: new Date("2026-11-20T09:00:00Z") };
    const { activity } = activityLog({ now: () => clock.now });
    for (const title of ["a", "b", "c", "d"]) {
      await activity.append([entry(title)]);
      clock.now = new Date(clock.now.getTime() + 3_600_000);
    }
    expect((await activity.list()).map((r) => r.item.title)).toEqual(["d", "c", "b", "a"]);
    expect((await activity.list({ since: new Date("2026-11-20T10:00:00Z") })).map((r) => r.item.title)).toEqual(["d", "c", "b"]);
    expect((await activity.list({ limit: 2 })).map((r) => r.item.title)).toEqual(["d", "c"]);
  });

  it("skips a record it can't read instead of failing the whole file", () => {
    const good = { id: "a1", at: NOW.toISOString(), ...entry("ok") };
    expect(ActivityFileSchema.parse([good, { id: "x", action: "teleported" }])).toEqual([good]);
  });
});
