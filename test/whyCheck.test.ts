import { describe, expect, it } from "vitest";
import { needsConfirming, whyCheckFor } from "../src/capture/confidence.js";
import { writeItems } from "../src/capture/writeItems.js";
import { buildBoardData, reasonIn } from "../src/board/data.js";
import { question } from "../src/board/inbox.js";
import { parse, withDetails, build } from "../src/integrations/eventDescription.js";
import { event, FakeCalendarStore, FakeTaskStore, task } from "./fakes.js";

/** Writes items the way the email job does, for a trusted sender. */
async function write(items: { events?: ReturnType<typeof event>[]; tasks?: ReturnType<typeof task>[] }, trusted = true) {
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  await writeItems({
    extraction: { events: items.events ?? [], tasks: items.tasks ?? [] },
    tasks,
    calendar,
    signal: new AbortController().signal,
    dedupKeys: new Set(),
    proposed: (i) => needsConfirming(i, { trustedSource: trusted }),
    whyCheck: (i, kind) => whyCheckFor(i, kind, { trustedSource: trusted }),
    taskNotes: (t) => t.notes,
    eventDetails: (e) => `${e.details}\n\nFrom email 2026-11-25`.trim(),
  });
  return { tasks, calendar };
}

describe("Why check", () => {
  it("an event Proposed by a rule gets the line, and the Inbox question says it", async () => {
    const { calendar } = await write({ events: [event({ title: "PTA quiz", date: "2026-12-05", startTime: "10:00", inferred: true })] });
    const e = calendar.events[0]!;
    expect(e.proposed).toBe(true);
    expect(parse(e.details).whyCheck).toBe("The rules say this kind of event needs a check");
    // After where it came from, before nothing else: its own paragraph.
    expect(e.details).toBe("From email 2026-11-25\n\nWhy check: The rules say this kind of event needs a check");
    const reason = reasonIn(e.details);
    expect(question({ type: "check-event", item: { kind: "event", id: e.id, title: e.title, date: e.date, time: e.startTime, project: null, reason } as never })).toBe(
      "Added to the calendar for Sat 5 Dec, 10:00. The rules say this kind of event needs a check. Keep it?",
    );
  });

  it("an inferred prep task gets the line, with the rule it followed, kept short", async () => {
    const { tasks } = await write({
      tasks: [
        task({ title: "Pack kit", inferred: true }),
        task({ title: "Money", inferred: true, rule: "money the evening before ".repeat(8) }),
      ],
    });
    expect(tasks.tasks[0]!.notes).toBe("Why check: Added by Family Board on its own judgement");
    const second = tasks.tasks[1]!;
    // A rule alone doesn't make it Proposed: its event would.
    expect(second.proposed).toBe(false);
    expect(second.notes).not.toContain("Why check");
    expect(whyCheckFor(task({ inferred: true, rule: "money the evening before ".repeat(8) }), "task")!.length).toBeLessThanOrEqual(80);
  });

  it("a plainly stated, trusted item gets no line; nor does a guess or an untrusted sender, which say why already", async () => {
    const stated = await write({ events: [event({ title: "Disco" })], tasks: [task({ title: "Bring £3" })] });
    expect(stated.calendar.events[0]!.details).not.toContain("Why check");
    expect(stated.tasks.tasks[0]!.notes).not.toContain("Why check");

    const guessed = await write({ events: [event({ title: "Disco", assumed: "6 read as 6pm", inferred: true })] });
    expect(guessed.calendar.events[0]!.details).not.toContain("Why check");
    const untrusted = await write({ events: [event({ title: "Disco", inferred: true })] }, false);
    expect(untrusted.calendar.events[0]!.details).not.toContain("Why check");
  });

  it("Keep removes it, from an event and from a task", async () => {
    const { calendar, tasks } = await write({
      events: [event({ title: "PTA quiz", inferred: true })],
      tasks: [task({ title: "Pack kit", inferred: true })],
    });
    const e = calendar.events[0]!;
    const { id: _i, proposed: _p, createdByService: _c, createdAt: _a, ...fields } = e;
    const kept = await calendar.update(e.id, fields, { proposed: false });
    expect(kept.details).toBe("From email 2026-11-25");
    await tasks.confirm(tasks.tasks[0]!.id);
    expect(tasks.tasks[0]!.notes).toBe("");
  });

  it("an update keeps it while the item is still Proposed", async () => {
    const { calendar } = await write({ events: [event({ title: "PTA quiz", inferred: true })] });
    const e = calendar.events[0]!;
    const { id: _i, proposed: _p, createdByService: _c, createdAt: _a, ...fields } = e;
    const updated = await calendar.update(e.id, { ...fields, details: "New room: hall\n\nChanged by email 2026-11-26: was start 10:00." }, { proposed: true });
    expect(parse(updated.details).whyCheck).toBe("The rules say this kind of event needs a check");
    expect(parse(updated.details).details).toBe("New room: hall");
    // And merging details directly leaves the paragraph where it was.
    expect(build(withDetails(parse(e.details), "Something new"))).toContain("Why check: The rules say this kind of event needs a check");
  });

  it("the row's subtitle leaves it out, and items made before it are unchanged", () => {
    const data = buildBoardData(
      [],
      [{ ...event({ title: "PTA quiz", date: "2026-11-23" }), id: "e1", details: "Bring a pen\n\nWhy check: The rules say this kind of event needs a check", about: null, proposed: true, createdByService: true, createdAt: null }],
      new Date("2026-11-23T09:00:00Z"),
      "Europe/London",
    );
    expect(data.today.events[0]).toMatchObject({ note: "Bring a pen", reason: "The rules say this kind of event needs a check." });
    expect(reasonIn("From email 2026-11-25")).toBeNull();
  });
});
