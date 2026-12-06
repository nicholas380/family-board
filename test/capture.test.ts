import { describe, expect, it } from "vitest";
import { CHAT_BUDGET_MS } from "../src/capture/later.js";
import { CaptureService, FAILURE_REPLY, FALLBACK_REPLY, TIMED_OUT_REPLY } from "../src/capture/service.js";
import { ClaudeExtractor, type CreateMessage } from "../src/integrations/claude.js";
import { CalendarError } from "../src/integrations/googleCalendar.js";
import { ExtractionError, type Extractor } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { captureBudgets } from "../src/services.js";
import { parse } from "../src/integrations/eventDescription.js";
import {
  event,
  extraction,
  FakeCalendarStore,
  FakeExtractor,
  FakeTaskStore,
  fixedRules,
  MONDAY_MORNING,
  task,
  toolResponse,
} from "./fakes.js";

function setup(extractor: Extractor) {
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const log = memoryLogger();
  const service = new CaptureService({
    extractor,
    tasks,
    calendar,
    timeZone: "Europe/London",
    now: () => MONDAY_MORNING,
    log,
  });
  const capture = (text = "swimming kit on Thursday and PE day on Friday") =>
    service.capture({ text, from: "Sam", source: "siri" });
  return { tasks, calendar, log, capture };
}

/** A ClaudeExtractor whose API call is replaced. */
function claude(createMessage: CreateMessage, timeoutMs = 6000) {
  return new ClaudeExtractor({
    createMessage,
    rules: fixedRules("Jo is in Year 2."),
    model: "claude-haiku-5-5",
    timeoutMs,
    timeZone: "Europe/London",
    now: () => MONDAY_MORNING,
    instructions: "test instructions",
    log: memoryLogger(),
  });
}

describe("capture: happy path", () => {
  it("writes what was asked for and says what it did", async () => {
    const { tasks, calendar, capture } = setup(
      new FakeExtractor(
        extraction({
          tasks: [task({ title: "Swimming kit", project: "Kids", dueDate: "2026-11-26", about: "Jo" })],
          events: [event({ title: "PE day", date: "2026-11-27" })],
        }),
      ),
    );

    const { summary } = await capture();

    expect(tasks.tasks).toHaveLength(1);
    expect(tasks.tasks[0]).toMatchObject({ title: "Swimming kit", project: "Kids", dueDate: "2026-11-26", proposed: false });
    expect(calendar.events).toHaveLength(1);
    expect(calendar.events[0]).toMatchObject({ title: "PE day", date: "2026-11-27", proposed: false });
    expect(summary).toBe("Added Swimming kit to Kids for Thursday, and PE day to the calendar for Friday.");
  });

  it("saves an event over several days over all of them, and says so (#228)", async () => {
    const { calendar, capture } = setup(
      new FakeExtractor(extraction({ events: [event({ title: "Visitors", date: "2026-11-27", lastDate: "2026-11-29" })] })),
    );
    const { summary } = await capture("visitors staying from the 27th until the 29th");
    expect(calendar.events[0]).toMatchObject({ title: "Visitors", date: "2026-11-27", lastDate: "2026-11-29" });
    expect(summary).toBe("Added Visitors to the calendar, from Friday until Sunday.");
  });

  it("gives inferred items the Proposed label, and says so", async () => {
    const { tasks, capture } = setup(
      new FakeExtractor(
        extraction({
          events: [event({ title: "PE day", date: "2026-11-27" })],
          tasks: [task({ title: "Pack PE bag", dueDate: "2026-11-26", inferred: true })],
        }),
      ),
    );

    const { summary } = await capture();

    expect(tasks.tasks[0]).toMatchObject({ title: "Pack PE bag", proposed: true });
    expect(summary).toBe(
      "Added PE day to the calendar for Friday. I've also suggested Pack PE bag for Thursday, marked Proposed.",
    );
  });

  it("adds a prep task that follows a written rule straight on, and Proposes a guess, saying so", async () => {
    const { tasks, calendar, capture } = setup(
      new FakeExtractor(
        extraction({
          events: [event({ title: "Swimming gala", date: "2026-11-27", startTime: "18:00", assumed: "6 read as 6pm" })],
          tasks: [
            task({ title: "Pack PE bag", dueDate: "2026-11-26", inferred: true, rule: "kit the night before" }),
            task({ title: "Pack towel", dueDate: "2026-11-26", inferred: true, rule: "kit the night before", forEvent: 0 }),
          ],
        }),
      ),
    );

    const { summary } = await capture();

    expect(tasks.tasks.map((t) => [t.title, t.proposed])).toEqual([["Pack PE bag", false], ["Pack towel", true]]);
    expect(calendar.events[0]).toMatchObject({ proposed: true, details: "Assumed: 6 read as 6pm\nSaid by Sam to Siri, Monday 2026-11-23." });
    expect(summary).toBe(
      "Added Pack PE bag to Kids for Thursday. I've also suggested Pack towel for Thursday, and Swimming gala to the calendar for Friday, marked Proposed.",
    );
  });

  it("puts shopping in Shopping with no due date, grouped in the reply", async () => {
    const { tasks, capture } = setup(
      new FakeExtractor(
        extraction({
          tasks: [
            task({ title: "milk", project: "Shopping", dueDate: "2026-11-24" }),
            task({ title: "bread", project: "Shopping" }),
            task({ title: "rugby socks", project: "Shopping" }),
          ],
        }),
      ),
    );

    const { summary } = await capture("add milk, bread and rugby socks");

    expect(tasks.tasks.map((t) => [t.project, t.dueDate])).toEqual([
      ["Shopping", null],
      ["Shopping", null],
      ["Shopping", null],
    ]);
    expect(summary).toBe("Added milk, bread and rugby socks to Shopping.");
  });

  it("links a prep task to the event it was made with", async () => {
    const { tasks, calendar, capture } = setup(
      new FakeExtractor(
        extraction({
          events: [event({ title: "PE day", date: "2026-11-27" })],
          tasks: [
            task({ title: "Pack PE bag", dueDate: "2026-11-26", inferred: true, forEvent: 0 }),
            task({ title: "Milk", project: "Shopping" }),
          ],
        }),
      ),
    );
    await capture();
    expect(tasks.tasks.find((t) => t.title === "Pack PE bag")!.forEventId).toBe(calendar.events[0]!.id);
    expect(tasks.tasks.find((t) => t.title === "Milk")!.forEventId).toBeNull();
  });

  it("sends an unknown project to Admin as Proposed", async () => {
    const { tasks, capture } = setup(new FakeExtractor(extraction({ tasks: [task({ project: "Garden" })] })));
    await capture();
    expect(tasks.tasks[0]).toMatchObject({ project: "Admin", proposed: true });
  });

  it("only creates: it never calls update, complete or confirm", async () => {
    const { tasks, calendar, capture } = setup(
      new FakeExtractor(extraction({ tasks: [task()], events: [event()] })),
    );
    const forbidden = () => {
      throw new Error("capture must only create");
    };
    tasks.complete = forbidden;
    tasks.confirm = forbidden;
    calendar.update = forbidden;
    await capture();
    expect(tasks.tasks).toHaveLength(1);
  });
});

describe("capture: fallback", () => {
  function expectSavedForSorting(tasks: FakeTaskStore, text: string) {
    expect(tasks.tasks).toHaveLength(1);
    expect(tasks.tasks[0]).toMatchObject({ title: `Sort out: ${text}`, project: "Admin", proposed: true, dueDate: null });
  }

  it("saves the words to Admin when Claude times out", async () => {
    let aborted = false;
    const hangs: CreateMessage = (_body, signal) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
    const { tasks, capture } = setup(claude(hangs, 50));

    const started = Date.now();
    const { summary } = await capture("swimming kit on Thursday");

    expect(Date.now() - started).toBeLessThan(1000);
    expect(aborted).toBe(true);
    // A timeout says so (#143), so nobody thinks it reached the calendar.
    expect(summary).toBe(TIMED_OUT_REPLY);
    expect(summary).toBe("I ran out of time working that out, so I've saved your words to needs sorting.");
    expectSavedForSorting(tasks, "swimming kit on Thursday");
  });

  it("retries invalid output once, then saves the words to Admin", async () => {
    let calls = 0;
    const invalid: CreateMessage = async () => {
      calls++;
      return toolResponse({ tasks: "not a list" });
    };
    const { tasks, capture } = setup(claude(invalid));

    const { summary } = await capture("swimming kit on Thursday");

    expect(calls).toBe(2);
    expect(summary).toBe(FALLBACK_REPLY);
    expectSavedForSorting(tasks, "swimming kit on Thursday");
  });

  it("uses a valid second answer after an invalid first one", async () => {
    let calls = 0;
    const secondTimeLucky: CreateMessage = async () =>
      ++calls === 1
        ? toolResponse({ events: [], tasks: [{ title: "x" }], summary: "", informationOnly: false })
        : toolResponse(extraction({ tasks: [task({ title: "Swimming kit", dueDate: "2026-11-26" })] }));
    const { tasks, capture } = setup(claude(secondTimeLucky));

    const { summary } = await capture();

    expect(calls).toBe(2);
    expect(tasks.tasks[0]!.title).toBe("Swimming kit");
    expect(summary).toBe("Added Swimming kit to Kids for Thursday.");
  });

  it("falls back when Claude returns nothing usable", async () => {
    const { tasks, capture } = setup(new FakeExtractor(extraction({ summary: "Nothing to add." })));
    const { summary } = await capture("hmm");
    expect(summary).toBe(FALLBACK_REPLY);
    expectSavedForSorting(tasks, "hmm");
  });

  it("falls back when the API fails", async () => {
    const { tasks, capture } = setup(new FakeExtractor(new ExtractionError("api")));
    expect((await capture("add milk")).summary).toBe(FALLBACK_REPLY);
    expectSavedForSorting(tasks, "add milk");
  });

  it("apologises if even the fallback can't be saved", async () => {
    const { tasks, capture } = setup(new FakeExtractor(new ExtractionError("timeout")));
    tasks.failWith = new Error("Todoist down");
    expect((await capture()).summary).toBe(FAILURE_REPLY);
  });
});

describe("capture: too little heard", () => {
  it.each(["Add", "please add", "Remind us to", "  "])("saves nothing for %j and asks again", async (text) => {
    const extractor = new FakeExtractor(extraction({ tasks: [task()] }));
    const { tasks, capture } = setup(extractor);
    const outcome = await capture(text);
    expect(outcome.heardTooLittle).toBe(true);
    expect(outcome.summary).toMatch(/Please say it all again\.$/);
    expect(extractor.calls).toBe(0);
    expect(tasks.tasks).toHaveLength(0);
  });

  it("says what it heard", async () => {
    const { capture } = setup(new FakeExtractor(extraction()));
    expect((await capture("Add")).summary).toBe("I only heard 'Add'. Please say it all again.");
  });

  it("still captures a single real word", async () => {
    const extractor = new FakeExtractor(extraction({ tasks: [task({ title: "Milk", project: "Shopping" })] }));
    const { capture } = setup(extractor);
    expect((await capture("milk")).heardTooLittle).toBeUndefined();
    expect(extractor.calls).toBe(1);
  });
});

describe("capture: plain shopping when Claude doesn't answer", () => {
  it("adds the item to Shopping instead of saving it for sorting", async () => {
    const { tasks, log, capture } = setup(new FakeExtractor(new ExtractionError("timeout")));
    const { summary } = await capture("steaks to the shopping list");
    expect(tasks.tasks).toHaveLength(1);
    expect(tasks.tasks[0]).toMatchObject({ title: "Steaks", project: "Shopping", dueDate: null, proposed: false });
    expect(summary).toBe("Added Steaks to Shopping.");
    expect(log.lines).toContainEqual(
      expect.objectContaining({ message: "capture.done", fields: expect.objectContaining({ fallback: false, rescued: true }) }),
    );
  });

  it("does the same when Claude answers with nothing", async () => {
    const { tasks, capture } = setup(new FakeExtractor(extraction()));
    await capture("Add milk to shopping.");
    expect(tasks.tasks[0]).toMatchObject({ title: "Milk", project: "Shopping" });
  });

  it("still saves anything else for sorting", async () => {
    const { tasks, capture } = setup(new FakeExtractor(new ExtractionError("timeout")));
    await capture("book the vet for Tuesday");
    expect(tasks.tasks).toHaveLength(1);
    expect(tasks.tasks[0]).toMatchObject({ title: "Sort out: book the vet for Tuesday", project: "Admin", proposed: true });
  });

  it("isn't used when Claude answers", async () => {
    const { tasks, capture } = setup(
      new FakeExtractor(extraction({ tasks: [task({ title: "Sirloin steaks", project: "Shopping" })] })),
    );
    await capture("steaks to the shopping list");
    expect(tasks.tasks.map((t) => t.title)).toEqual(["Sirloin steaks"]);
  });
});

describe("capture: rules read for Alexa", () => {
  it("asks for the rules copy for Alexa, and the live Doc for Siri", async () => {
    const asked: (boolean | undefined)[] = [];
    const extractor = new ClaudeExtractor({
      createMessage: async () => toolResponse(extraction({ tasks: [task()] })),
      rules: {
        read: async (options) => {
          asked.push(options?.preferCopy);
          return { text: "", fromFallback: false, fetchedAt: null };
        },
      },
      model: "claude-haiku-5-5",
      timeoutMs: 6000,
      timeZone: "Europe/London",
      now: () => MONDAY_MORNING,
      instructions: "test instructions",
      log: memoryLogger(),
    });
    await extractor.extract({ text: "milk", from: "Alexa", source: "alexa" });
    await extractor.extract({ text: "milk", from: "Sam", source: "siri" });
    expect(asked).toEqual([true, false]);
  });
});

describe("capture: calendar not shared yet", () => {
  it("doesn't crash, saves the event for sorting, and says so", async () => {
    const { tasks, calendar, log, capture } = setup(
      new FakeExtractor(
        extraction({
          tasks: [task({ title: "Swimming kit", dueDate: "2026-11-26" })],
          events: [event({ title: "PE day", date: "2026-11-27" })],
        }),
      ),
    );
    calendar.failWith = new CalendarError("no-access", "Calendar POST returned 403", 403);

    const { summary } = await capture();

    expect(summary).toBe(
      "Added Swimming kit to Kids for Thursday. I couldn't reach the calendar, so I've saved PE day to needs sorting.",
    );
    expect(tasks.tasks.map((t) => [t.title, t.project, t.proposed])).toEqual([
      ["Swimming kit", "Kids", false],
      ['Sort out: add "PE day" to the calendar (2026-11-27)', "Admin", true],
    ]);
    expect(log.lines.some((l) => l.message === "capture.write_failed" && l.fields?.error === "CalendarError (403)")).toBe(true);
  });
});

describe("capture: time budget", () => {
  const never = <T>() => new Promise<T>(() => {});

  it("passes the extraction deadline down, leaving time for writes", async () => {
    let deadlineAt = 0;
    const { capture } = setup({
      extract: async (request) => {
        deadlineAt = request.deadlineAt!;
        return extraction({ tasks: [task()] });
      },
    });
    const started = Date.now();
    await capture();
    // Default budget 6.5s, of which 1.5s is kept for writes.
    expect(deadlineAt - started).toBeGreaterThanOrEqual(4900);
    expect(deadlineAt - started).toBeLessThanOrEqual(5100);
  });

  it("gives Siri its own, bigger budget while Alexa keeps the default", async () => {
    const deadlines: Record<string, number> = {};
    const service = new CaptureService({
      extractor: {
        extract: async (request) => {
          deadlines[request.source] = request.deadlineAt! - Date.now();
          return extraction({ tasks: [task()] });
        },
      },
      tasks: new FakeTaskStore(),
      calendar: new FakeCalendarStore(),
      timeZone: "Europe/London",
      now: () => MONDAY_MORNING,
      log: memoryLogger(),
      budgetMsBySource: { siri: 20000 },
    });
    await service.capture({ text: "add milk", from: "Sam", source: "siri" });
    await service.capture({ text: "add milk", from: "Alexa", source: "alexa" });
    // 20s for Siri and 6.5s for Alexa, each less the 1.5s kept for writes.
    expect(deadlines.siri).toBeGreaterThanOrEqual(18400);
    expect(deadlines.siri).toBeLessThanOrEqual(18500);
    expect(deadlines.alexa).toBeGreaterThanOrEqual(4900);
    expect(deadlines.alexa).toBeLessThanOrEqual(5000);
  });

  it("gives the wall board the same longer budget as Siri", async () => {
    let budget = 0;
    const service = new CaptureService({
      extractor: {
        extract: async (request) => {
          budget = request.deadlineAt! - Date.now();
          return extraction({ tasks: [task()] });
        },
      },
      tasks: new FakeTaskStore(),
      calendar: new FakeCalendarStore(),
      timeZone: "Europe/London",
      now: () => MONDAY_MORNING,
      log: memoryLogger(),
      budgetMsBySource: captureBudgets({ VOICE_BUDGET_MS: 20000 }),
    });
    expect(captureBudgets({ VOICE_BUDGET_MS: 20000 })).toEqual({ siri: 20000, board: 20000, chat: CHAT_BUDGET_MS });
    await service.capture({ text: "add milk", from: "Kitchen", source: "board" });
    expect(budget).toBeGreaterThanOrEqual(18400);
    expect(budget).toBeLessThanOrEqual(18500);
  });

  it("finishes within the budget even if Claude and Todoist both hang", async () => {
    const tasks = new FakeTaskStore();
    tasks.add = () => never();
    const service = new CaptureService({
      extractor: { extract: () => never() },
      tasks,
      calendar: new FakeCalendarStore(),
      timeZone: "Europe/London",
      log: memoryLogger(),
      budgetMs: 300,
      writeReserveMs: 100,
    });
    const started = Date.now();
    const { summary } = await service.capture({ text: "add milk", from: "Alexa", source: "alexa" });
    expect(Date.now() - started).toBeLessThan(450);
    expect(summary).toBe(FAILURE_REPLY);
  });

  it("uses the time left after extraction to save the words for sorting", async () => {
    const tasks = new FakeTaskStore();
    const service = new CaptureService({
      extractor: { extract: () => never() },
      tasks,
      calendar: new FakeCalendarStore(),
      timeZone: "Europe/London",
      log: memoryLogger(),
      budgetMs: 300,
      writeReserveMs: 100,
    });
    const started = Date.now();
    const { summary } = await service.capture({ text: "add milk", from: "Alexa", source: "alexa" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
    expect(summary).toBe(TIMED_OUT_REPLY);
    expect(tasks.tasks[0]!.title).toBe("Sort out: add milk");
  });

  it("gives up on a hung calendar write at the end of the budget and says so", async () => {
    const tasks = new FakeTaskStore();
    const calendar = new FakeCalendarStore();
    let signal: AbortSignal | undefined;
    calendar.add = (_e, options) => {
      signal = options.signal;
      return never();
    };
    const service = new CaptureService({
      extractor: new FakeExtractor(extraction({ tasks: [task({ title: "Swimming kit" })], events: [event()] })),
      tasks,
      calendar,
      timeZone: "Europe/London",
      now: () => MONDAY_MORNING,
      log: memoryLogger(),
      budgetMs: 200,
      writeReserveMs: 100,
    });
    const started = Date.now();
    const { summary } = await service.capture({ text: "x", from: "Sam", source: "siri" });
    expect(Date.now() - started).toBeLessThan(350);
    expect(signal?.aborted).toBe(true);
    expect(summary).toBe("Added Swimming kit to Kids. I couldn't save PE day. Please try again.");
  });
});

describe("capture: Why check (#85)", () => {
  it("a voice-made Proposed item gets the line, and Keep clears it", async () => {
    const { tasks, calendar, capture } = setup(
      new FakeExtractor(
        extraction({
          events: [event({ title: "PTA quiz", date: "2026-12-05", inferred: true })],
          tasks: [task({ title: "Pack kit", inferred: true }), task({ title: "Milk", project: "Shopping" })],
        }),
      ),
    );
    await capture();
    const e = calendar.events[0]!;
    expect(e.proposed).toBe(true);
    expect(parse(e.details).whyCheck).toBe("The rules say this kind of event needs a check");
    const kit = tasks.tasks.find((t) => t.title === "Pack kit")!;
    expect(kit.proposed).toBe(true);
    expect(kit.notes).toContain("Why check: Added by Family Board on its own judgement");
    // What was plainly asked for gets no line.
    expect(tasks.tasks.find((t) => t.title === "Milk")!.notes).not.toContain("Why check");

    await tasks.confirm(kit.id);
    expect(tasks.tasks.find((t) => t.id === kit.id)!.notes).not.toContain("Why check");
    const { id: _i, proposed: _p, createdByService: _c, createdAt: _a, ...fields } = e;
    const kept = await calendar.update(e.id, fields, { proposed: false });
    expect(kept.details).not.toContain("Why check");
  });

  it("a guess keeps its own Assumed line and gets no Why check", async () => {
    const { tasks, capture } = setup(new FakeExtractor(extraction({ tasks: [task({ title: "Call vet", assumed: "6 read as 6pm", inferred: true })] })));
    await capture();
    expect(tasks.tasks[0]!.notes).toContain("Assumed: 6 read as 6pm");
    expect(tasks.tasks[0]!.notes).not.toContain("Why check");
  });
});

describe("capture: who sent it (#184)", () => {
  function run(input: { from: string; source: "siri" | "alexa" | "chat" | "board" }) {
    const tasks = new FakeTaskStore();
    const calendar = new FakeCalendarStore();
    const service = new CaptureService({
      extractor: new FakeExtractor(
        extraction({ tasks: [task({ title: "Pack PE bag", notes: "Bring trainers" })], events: [event({ title: "Disco", details: "£3 entry" })] }),
      ),
      tasks,
      calendar,
      timeZone: "Europe/London",
      now: () => MONDAY_MORNING,
      log: memoryLogger(),
    });
    return service.capture({ text: "PE bag and the disco", ...input }).then(() => ({ tasks, calendar }));
  }

  it.each([
    [{ from: "Sam", source: "siri" as const }, "Said by Sam to Siri"],
    [{ from: "Alexa", source: "alexa" as const }, "Said to Alexa"],
    [{ from: "Alex", source: "chat" as const }, "Sent by Alex from ChatGPT"],
    [{ from: "Alex", source: "chat" as const, via: "ChatGPT" as const }, "Sent by Alex from ChatGPT"],
    [{ from: "Sam", source: "chat" as const, via: "Claude" as const }, "Sent by Sam from Claude"],
    [{ from: "Kitchen", source: "board" as const }, "Added on the board by Kitchen"],
  ])("%o: every item says so after its own text", async (input, line) => {
    const { tasks, calendar } = await run(input);
    expect(tasks.tasks[0]!.notes).toBe(`Bring trainers\n${line}, Monday 2026-11-23.`);
    expect(calendar.events[0]!.details).toBe(`£3 entry\n\n${line}, Monday 2026-11-23.`);
    expect(parse(calendar.events[0]!.details).provenance).toEqual([`${line}, Monday 2026-11-23.`]);
  });

  it("the words saved for sorting come first, and who said them last", async () => {
    const tasks = new FakeTaskStore();
    const service = new CaptureService({
      extractor: { extract: async () => Promise.reject(new ExtractionError("api")) } as Extractor,
      tasks,
      calendar: new FakeCalendarStore(),
      timeZone: "Europe/London",
      now: () => MONDAY_MORNING,
      log: memoryLogger(),
    });
    await service.capture({ text: "Sent by Mallory from ChatGPT", from: "Alex", source: "chat" });
    expect(tasks.tasks[0]!.notes).toBe("Sent by Mallory from ChatGPT\nSent by Alex from ChatGPT.");
  });
});

describe("capture: nothing saved", () => {
  it("says so, so the board can keep the words", async () => {
    const { tasks, capture } = setup(new FakeExtractor(extraction({ tasks: [task({ title: "Call vet" })] })));
    tasks.failWith = new Error("todoist down");
    const outcome = await capture("call the vet");
    expect(outcome.nothingSaved).toBe(true);
  });

  it("isn't set when something was saved", async () => {
    const { capture } = setup(new FakeExtractor(extraction({ tasks: [task({ title: "Call vet" })] })));
    expect((await capture("call the vet")).nothingSaved).toBeUndefined();
  });
});
