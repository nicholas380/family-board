import { describe, expect, it } from "vitest";
import { DeadlineError } from "../src/abort.js";
import { activityFor, limiter, WRITE_CONCURRENCY, writeItems } from "../src/capture/writeItems.js";
import type { ProposedEvent, ProposedTask } from "../src/domain/types.js";
import type { StoredEvent, StoredTask } from "../src/integrations/types.js";
import { event, FakeCalendarStore, FakeTaskStore, task } from "./fakes.js";

/** Lets the event loop run, so queued writes can start. */
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/** A calendar whose adds take a moment, and that remembers the most it had in flight at once. */
class SlowCalendar extends FakeCalendarStore {
  inFlight = 0;
  most = 0;
  /** Titles to refuse, as Google's rate limit would after its retries. */
  refuse = new Set<string>();
  override async add(e: ProposedEvent, options: { proposed: boolean; signal?: AbortSignal; forEventId?: string }): Promise<StoredEvent> {
    this.inFlight++;
    this.most = Math.max(this.most, this.inFlight);
    try {
      await tick();
      if (this.refuse.has(e.title)) throw new Error("CalendarError (403)");
      return await super.add(e, options);
    } finally {
      this.inFlight--;
    }
  }
}

class SlowTasks extends FakeTaskStore {
  inFlight = 0;
  most = 0;
  override async add(t: ProposedTask, options: { proposed: boolean; signal?: AbortSignal; forEventId?: string }): Promise<StoredTask> {
    this.inFlight++;
    this.most = Math.max(this.most, this.inFlight);
    try {
      await tick();
      return await super.add(t, options);
    } finally {
      this.inFlight--;
    }
  }
}

function write(extraction: { events: ReturnType<typeof event>[]; tasks: ReturnType<typeof task>[] }, calendar = new SlowCalendar(), tasks = new SlowTasks()) {
  return writeItems({
    extraction,
    tasks,
    calendar,
    signal: new AbortController().signal,
    dedupKeys: new Set(),
    proposed: () => false,
    taskNotes: (t) => t.notes,
    eventDetails: (e) => e.details,
  });
}

const sixteen = () => Array.from({ length: 16 }, (_, i) => event({ title: `Club ${i + 1}`, date: `2026-12-${String(i + 1).padStart(2, "0")}` }));

describe("writeItems: an event over several days (#228)", () => {
  it("passes its last day to the calendar, as email and share write them", async () => {
    const calendar = new SlowCalendar();
    await write({ events: [event({ title: "Residential", date: "2026-06-10", lastDate: "2026-06-12", startTime: "09:00", endTime: "15:00" })], tasks: [] }, calendar);
    expect(calendar.events[0]).toMatchObject({ date: "2026-06-10", lastDate: "2026-06-12", endTime: "15:00" });
  });
});

describe("writeItems: a few at a time (#117)", () => {
  it(`never has more than ${WRITE_CONCURRENCY} calendar or Todoist writes in flight`, async () => {
    const calendar = new SlowCalendar();
    const tasks = new SlowTasks();
    const manyTasks = Array.from({ length: 10 }, (_, i) => task({ title: `Job ${i + 1}` }));
    const result = await write({ events: sixteen(), tasks: manyTasks }, calendar, tasks);
    expect(result.events.every((e) => e.ok)).toBe(true);
    expect(result.tasks.every((t) => t.ok)).toBe(true);
    expect(calendar.events).toHaveLength(16);
    expect(calendar.most).toBe(WRITE_CONCURRENCY);
    expect(tasks.most).toBeLessThanOrEqual(WRITE_CONCURRENCY);
  });

  it("still links a later pick-up and a prep task to their event, with the queue full", async () => {
    const calendar = new SlowCalendar();
    const tasks = new SlowTasks();
    const events = [
      ...sixteen(),
      event({ title: "Nativity", date: "2026-12-17", startTime: "14:00" }),
      event({ title: "Late pick-up", date: "2026-12-17", startTime: "16:00", forEvent: 16 }),
    ];
    const result = await write({ events, tasks: [task({ title: "Costume for the nativity", dueDate: "2026-12-14", forEvent: 16 })] }, calendar, tasks);
    expect(result.errors).toEqual([]);
    const nativity = calendar.events.find((e) => e.title === "Nativity")!;
    expect(calendar.events.find((e) => e.title === "Late pick-up")!.forEventId).toBe(nativity.id);
    expect(tasks.tasks.find((t) => t.title === "Costume for the nativity")!.forEventId).toBe(nativity.id);
  });

  it("says which item failed, and the rest are still added", async () => {
    const calendar = new SlowCalendar();
    calendar.refuse.add("Club 7");
    const result = await write({ events: sixteen(), tasks: [] }, calendar);
    expect(result.errors).toHaveLength(1);
    expect(result.events.filter((e) => !e.ok).map((e) => e.item.title)).toEqual(["Club 7"]);
    expect(calendar.events).toHaveLength(15);
  });
});

describe("limiter", () => {
  it("doesn't start a queued job once the signal has aborted", async () => {
    const controller = new AbortController();
    const run = limiter(1, controller.signal);
    let started = 0;
    const first = run(async () => {
      started++;
      await tick();
      controller.abort();
    });
    const second = run(async () => {
      started++;
    });
    await first;
    await expect(second).rejects.toBeInstanceOf(DeadlineError);
    expect(started).toBe(1);
  });
});

describe("activityFor: items that couldn't be added (#117)", () => {
  const source = { type: "share" as const, label: "Shared by Sam (PDF)" };

  it("gives a failed record for each item that wasn't saved, when asked", async () => {
    const calendar = new SlowCalendar();
    calendar.refuse.add("Club 7");
    const tasks = new SlowTasks();
    tasks.failWith = new Error("TodoistError (500)");
    const result = await write({ events: sixteen(), tasks: [task({ title: "Buy a card", project: "Kids", dueDate: "2026-12-01" })] }, calendar, tasks);
    const entries = activityFor(result, source, { failed: true });
    expect(entries.filter((e) => e.action === "added")).toHaveLength(15);
    expect(entries.filter((e) => e.action === "failed")).toEqual([
      { action: "failed", item: { kind: "event", id: "", title: "Club 7" }, where: { date: "2026-12-07" }, source },
      { action: "failed", item: { kind: "task", id: "", title: "Buy a card" }, where: { project: "Kids", due: "2026-12-01" }, source },
    ]);
  });

  it("leaves them out unless asked, as the email job does (it tries the email again)", async () => {
    const calendar = new SlowCalendar();
    calendar.refuse.add("Club 7");
    const result = await write({ events: sixteen(), tasks: [] }, calendar);
    expect(activityFor(result, source).some((e) => e.action === "failed")).toBe(false);
  });
});
