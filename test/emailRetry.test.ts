import { describe, expect, it } from "vitest";
import { EmailJob } from "../src/email/job.js";
import { forgetMessages, GMAIL_ID, retryMessages } from "../src/email/retry.js";
import { ExtractionError } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { email, FakeEmailExtractor, FakeGmail, FakeProcessedStore } from "./emailFakes.js";
import { extraction, FakeCalendarStore, FakeTaskStore, fixedRules, task } from "./fakes.js";

/** npm run email-retry: reading a message again after the job gave up on it (#61). */

const NOW = new Date("2026-11-24T19:00:00Z");
const RULES = "Trusted senders: school.example.sch.uk\nJo is in Year 2.";
const PANTO = "18c2f0a1b2c3d4e5";
const OTHER = "18c2f0a1b2c3d4e6";

describe("forgetting a message", () => {
  it("takes it out of the done list and clears its failures, leaving the rest", () => {
    const state = {
      processed: { [PANTO]: "2026-11-24T19:00:00Z", [OTHER]: "2026-11-24T19:00:00Z", keep: "2026-11-23T10:00:00Z" },
      failures: { [OTHER]: { count: 2, lastAt: "2026-11-24T18:00:00Z" } },
    };
    const result = forgetMessages(state, [PANTO, OTHER, "0000000000000000"]);
    expect(result.state).toEqual({ processed: { keep: "2026-11-23T10:00:00Z" }, failures: {} });
    expect(result.forgotten).toEqual([PANTO, OTHER]);
    expect(result.unknown).toEqual(["0000000000000000"]);
    // The original isn't changed.
    expect(Object.keys(state.processed)).toHaveLength(3);
  });

  it("only takes Gmail's hex message IDs", () => {
    expect(GMAIL_ID.test(PANTO)).toBe(true);
    for (const bad of ["", "../state", "18c2f0a1b2c3d4e5; rm", "ZZZZZZZZZZ"]) expect(GMAIL_ID.test(bad)).toBe(false);
  });

  it("saves with the generation it read, trying again if a run saved in between", async () => {
    const store = new FakeProcessedStore({ processed: { [PANTO]: NOW.toISOString() }, failures: {} });
    store.conflictOnSave = 1;
    expect(await retryMessages(store, [PANTO])).toEqual({ forgotten: [PANTO], unknown: [] });
    expect(store.state.processed).toEqual({});
    expect(store.saves).toBe(2);
  });

  it("doesn't save when there's nothing to forget", async () => {
    const store = new FakeProcessedStore();
    expect(await retryMessages(store, [PANTO])).toEqual({ forgotten: [], unknown: [PANTO] });
    expect(store.saves).toBe(0);
  });
});

describe("after a retry, the next run", () => {
  it("reads the message again, and recognises the task the share already added instead of duplicating it", async () => {
    const message = email({ id: PANTO, subject: "Panto trip", sentAt: new Date("2026-11-24T16:40:00Z") });
    const tasks = new FakeTaskStore();
    // From the share at 18:46: already on the board.
    await tasks.add(task({ title: "Return panto permission slip", dueDate: "2026-12-01", about: "Jo" }), { proposed: false });
    // The give-up from 19:00.
    const state = new FakeProcessedStore({ processed: { [PANTO]: NOW.toISOString() }, failures: {} });

    // First, the job leaves it alone.
    let calls = 0;
    const extractor = new FakeEmailExtractor((request) => {
      calls++;
      expect(request.existing).toContainEqual({ ref: "T1", kind: "task", title: "Return panto permission slip", date: "2026-12-01" });
      return extraction({ tasks: [task({ title: "Return panto permission slip", dueDate: "2026-12-01", about: "Jo" })] });
    });
    const job = new EmailJob({
      gmail: new FakeGmail([message]),
      state,
      extractor,
      tasks,
      calendar: new FakeCalendarStore(),
      rules: fixedRules(RULES),
      timeZone: "Europe/London",
      maxPerRun: 10,
      now: () => NOW,
      log: memoryLogger(),
    });
    expect((await job.run()).seen).toBe(0);

    await retryMessages(state, [PANTO]);
    const summary = await job.run();

    expect(calls).toBe(1);
    expect(summary.processed).toBe(1);
    expect(summary.duplicatesSkipped).toBe(1);
    expect(tasks.tasks.filter((t) => t.title === "Return panto permission slip")).toHaveLength(1);
    expect(state.state.processed[PANTO]).toBe(NOW.toISOString());
  });

  it("counts failures from zero again", async () => {
    const state = new FakeProcessedStore({ processed: {}, failures: { [PANTO]: { count: 2, lastAt: NOW.toISOString() } } });
    await retryMessages(state, [PANTO]);
    const job = new EmailJob({
      gmail: new FakeGmail([email({ id: PANTO })]),
      state,
      extractor: new FakeEmailExtractor(() => {
        throw new ExtractionError("api");
      }),
      tasks: new FakeTaskStore(),
      calendar: new FakeCalendarStore(),
      rules: fixedRules(RULES),
      timeZone: "Europe/London",
      maxPerRun: 10,
      now: () => NOW,
      log: memoryLogger(),
    });
    await job.run();
    expect(state.state.failures[PANTO]!.count).toBe(1);
  });
});
