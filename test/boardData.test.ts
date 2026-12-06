import { describe, expect, it } from "vitest";
import { buildBoardData, BoardDataService, noteLine } from "../src/board/data.js";
import type { StoredEvent, StoredTask } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { FakeCalendarStore, FakeTaskStore } from "./fakes.js";

const TZ = "Europe/London";
let n = 0;

function t(o: Partial<StoredTask> = {}): StoredTask {
  n++;
  return {
    id: `t${n}`, title: `Task ${n}`, dueDate: null, project: "Kids", about: null, assignee: null, notes: "",
    completed: false, proposed: false, createdByService: false, forEventId: null, createdAt: null, ...o,
  };
}
function e(o: Partial<StoredEvent> = {}): StoredEvent {
  n++;
  return {
    id: `e${n}`, title: `Event ${n}`, date: "2026-11-23", startTime: null, endTime: null, location: null, about: null,
    details: "", proposed: false, createdByService: false, createdAt: null, ...o,
  };
}
const titles = (items: { title: string }[]) => items.map((i) => i.title);

// Monday 23 November 2026, 09:00 in London.
const MONDAY = new Date("2026-11-23T09:00:00Z");

describe("today", () => {
  it("has today's events (all-day first, then by time) and tasks due today or overdue (oldest first)", () => {
    const data = buildBoardData(
      [
        t({ title: "Due today", dueDate: "2026-11-23" }),
        t({ title: "Overdue", dueDate: "2026-11-20" }),
        t({ title: "Tomorrow", dueDate: "2026-11-24" }),
        t({ title: "No date" }),
        t({ title: "Done", dueDate: "2026-11-23", completed: true }),
      ],
      [
        e({ title: "Swimming", startTime: "17:00" }),
        e({ title: "INSET day" }),
        e({ title: "Breakfast club", startTime: "07:45" }),
        e({ title: "Not today", date: "2026-11-24" }),
      ],
      MONDAY,
      TZ,
    );
    expect(data.today).toMatchObject({ date: "2026-11-23", dayName: "Monday" });
    expect(titles(data.today.events)).toEqual(["INSET day", "Breakfast club", "Swimming"]);
    expect(titles(data.today.tasks)).toEqual(["Overdue", "Due today"]);
  });
});

describe("tomorrow", () => {
  it("has tomorrow's events and tasks, and the prep tasks for tomorrow's events whatever their due date", () => {
    const disco = e({ title: "Disco", date: "2026-11-24", startTime: "18:00", createdByService: true });
    const data = buildBoardData(
      [
        t({ title: "£3 for disco", dueDate: "2026-11-23", forEventId: disco.id, createdByService: true }),
        t({ title: "Iron costume", dueDate: "2026-11-24", forEventId: disco.id, createdByService: true }),
        t({ title: "Glow sticks", forEventId: disco.id, createdByService: true }),
        t({ title: "Library book", dueDate: "2026-11-24" }),
        t({ title: "Prep for another day", forEventId: "other" }),
      ],
      [disco, e({ title: "Today", date: "2026-11-23" })],
      MONDAY,
      TZ,
    );
    expect(data.tomorrow).toMatchObject({ date: "2026-11-24", dayName: "Tuesday" });
    expect(titles(data.tomorrow.events)).toEqual(["Disco"]);
    expect(titles(data.tomorrow.prep)).toEqual(["£3 for disco", "Iron costume", "Glow sticks"]);
    // A prep task due tomorrow is listed once, under prep.
    expect(titles(data.tomorrow.tasks)).toEqual(["Library book"]);
  });
});

describe("needs sorting", () => {
  it("has Proposed tasks and events, and Sort out: and Check: tasks, oldest first", () => {
    const data = buildBoardData(
      [
        t({ title: "Proposed task", proposed: true, createdAt: "2026-11-20T10:00:00Z" }),
        t({ title: "Sort out: shared PDF from Sam", proposed: false, createdAt: "2026-11-18T10:00:00Z" }),
        t({ title: "Check: Disco: email says moved", proposed: true, createdAt: "2026-11-22T10:00:00Z" }),
        t({ title: "Ordinary", createdAt: "2026-11-01T00:00:00Z" }),
        t({ title: "Unknown age", proposed: true, createdAt: null }),
      ],
      [
        e({ title: "Proposed event", proposed: true, date: "2026-12-04", createdAt: "2026-11-19T10:00:00Z" }),
        e({ title: "Confirmed event", date: "2026-12-04", createdAt: "2026-11-10T10:00:00Z" }),
      ],
      MONDAY,
      TZ,
    );
    expect(titles(data.needsSorting)).toEqual([
      "Sort out: shared PDF from Sam",
      "Proposed event",
      "Proposed task",
      "Check: Disco: email says moved",
      "Unknown age",
    ]);
  });
});

describe("the week", () => {
  it("covers the 7 days after tomorrow, grouped by day, events then tasks", () => {
    const data = buildBoardData(
      [t({ title: "Return form", dueDate: "2026-11-25" }), t({ title: "Too far", dueDate: "2026-12-03" })],
      [
        e({ title: "Tomorrow", date: "2026-11-24" }),
        e({ title: "Wednesday swim", date: "2026-11-25", startTime: "17:00" }),
        e({ title: "Last day", date: "2026-12-02" }),
      ],
      MONDAY,
      TZ,
    );
    expect(data.week.map((d) => `${d.dayName} ${d.date}`)).toEqual([
      "Wednesday 2026-11-25", "Thursday 2026-11-26", "Friday 2026-11-27", "Saturday 2026-11-28",
      "Sunday 2026-11-29", "Monday 2026-11-30", "Tuesday 2026-12-01",
    ]);
    expect(titles(data.week[0]!.items)).toEqual(["Wednesday swim", "Return form"]);
    expect(data.week.flatMap((d) => titles(d.items))).not.toContain("Last day");
    expect(data.week.flatMap((d) => titles(d.items))).not.toContain("Tomorrow");
  });
});

describe("the calendar", () => {
  it("shows an all-day event over several days on each day it covers, first, and only on its first day elsewhere (#172)", () => {
    const data = buildBoardData(
      [],
      [
        e({ title: "Swim", date: "2026-11-25", startTime: "08:00" }),
        e({ title: "Inset days", date: "2026-11-24", lastDate: "2026-11-26" }),
        e({ title: "Late night", date: "2026-11-24", startTime: "22:00", endTime: "01:00" }),
      ],
      MONDAY,
      TZ,
    );
    const on = (date: string) => titles(data.calendar.find((d) => d.date === date)!.events);
    expect(on("2026-11-24")).toEqual(["Inset days", "Late night"]);
    expect(on("2026-11-25")).toEqual(["Inset days", "Swim"]);
    expect(on("2026-11-26")).toEqual(["Inset days"]);
    expect(on("2026-11-27")).toEqual([]);
    expect(data.calendar.find((d) => d.date === "2026-11-25")!.events[0]).toMatchObject({ date: "2026-11-24", lastDate: "2026-11-26" });
    expect(data.week.flatMap((d) => titles(d.items))).not.toContain("Inset days");
  });

  it("shows a timed event over several days on each day it covers, as an all-day bar after the first", () => {
    const data = buildBoardData(
      [],
      [
        e({ title: "Swim", date: "2026-11-25", startTime: "08:00" }),
        e({ title: "Horse holiday", date: "2026-11-24", startTime: "17:00", endTime: "18:00", lastDate: "2026-11-26" }),
      ],
      MONDAY,
      TZ,
    );
    const day = (date: string) => data.calendar.find((d) => d.date === date)!.events;
    expect(titles(day("2026-11-24"))).toEqual(["Horse holiday"]);
    expect(day("2026-11-24")[0]).toMatchObject({ time: "17:00", endTime: "18:00", lastDate: "2026-11-26" });
    expect(titles(day("2026-11-25"))).toEqual(["Horse holiday", "Swim"]);
    expect(day("2026-11-25")[0]).toMatchObject({ date: "2026-11-24", time: null, endTime: "18:00", lastDate: "2026-11-26" });
    expect(titles(day("2026-11-26"))).toEqual(["Horse holiday"]);
    expect(titles(day("2026-11-27"))).toEqual([]);
    // Today and Tomorrow show it on its first day only, with its start time.
    expect(titles(data.tomorrow.events)).toEqual(["Horse holiday"]);
    expect(data.tomorrow.events[0]!.time).toBe("17:00");
  });
});

describe("shopping", () => {
  it("lists open Shopping tasks, alphabetically", () => {
    const data = buildBoardData(
      [t({ title: "milk", project: "Shopping" }), t({ title: "bread", project: "Shopping" }), t({ title: "eggs", project: "Shopping", completed: true }), t({ title: "Not shopping" })],
      [],
      MONDAY,
      TZ,
    );
    expect(titles(data.shopping)).toEqual(["bread", "milk"]);
  });
});

describe("items", () => {
  it("carry the fields the board needs, with a short note", () => {
    const data = buildBoardData(
      [t({ id: "t-x", title: "PE kit", dueDate: "2026-11-23", project: "Kids", about: "Jo", assignee: "Alex", proposed: true, createdByService: true, notes: `${"x".repeat(130)}\nsecond line` })],
      [e({ id: "e-x", title: "Disco", startTime: "18:00", endTime: "19:30", details: "£3 entry\n\nFrom email ..." })],
      MONDAY,
      TZ,
    );
    expect(data.today.tasks[0]).toEqual({
      kind: "task", id: "t-x", title: "PE kit", date: "2026-11-23", time: null, endTime: null, project: "Kids",
      about: "Jo", assignee: "Alex", proposed: true, createdByService: true, note: `${"x".repeat(119)}…`, createdAt: null,
      details: `${"x".repeat(130)}\nsecond line`, boardNotes: [], reason: null, gaveUp: false, source: null,
    });
    expect(data.today.events[0]).toMatchObject({ kind: "event", id: "e-x", time: "18:00", endTime: "19:30", project: null, note: "£3 entry" });
    expect(noteLine("short")).toBe("short");
  });

  it("keep the whole write-up when the note leaves some out, and only then (#200)", () => {
    const long = "Bring £3 in an envelope.\nAn adult must stay.\n\n\n\nWear something warm.";
    const data = buildBoardData(
      [
        t({ title: "Short", dueDate: "2026-11-23", notes: "Just this" }),
        t({ title: "Long", dueDate: "2026-11-23", notes: `${long}\nFrom email (Gmail message m1): "Disco" from pta@example.org, sent Friday 2026-11-20.` }),
      ],
      [e({ title: "Disco", startTime: "18:00", details: `£3 entry. Doors 5:45.\nNo glitter, please.\n\nFrom email 2026-11-20` })],
      MONDAY,
      TZ,
    );
    const short = data.today.tasks.find((x) => x.title === "Short");
    const longTask = data.today.tasks.find((x) => x.title === "Long");
    expect(short!.note).toBe("Just this");
    expect(short!.details).toBeUndefined();
    // The row says there's more; the tray has the whole of it, but never where it came from.
    expect(longTask!.note).toBe("Bring £3 in an envelope…");
    expect(longTask!.details).toBe("Bring £3 in an envelope.\nAn adult must stay.\n\nWear something warm.");
    expect(data.today.events[0]).toMatchObject({ note: "£3 entry. Doors 5:45…", details: "£3 entry. Doors 5:45.\nNo glitter, please." });
    expect(noteLine("one\n\n  ")).toBe("one");
  });

  it("leave history and provenance lines out of the note, and keep details and board notes", () => {
    const data = buildBoardData(
      [t({ title: "Boiler", dueDate: "2026-11-23", notes: "From email 2026-11-20\nChanged on the board (Kitchen) 2026-11-24: was due no date.\nNumber on the fridge" })],
      [
        e({ title: "Books due back", details: "Bring the red bag\n\nFrom email 2026-11-20\n\nChanged on the board (Kitchen) 2026-11-25: was start 16:00.\n\nNote from the board (Kitchen, 25 Nov): leave early" }),
        e({ title: "Only history", details: "From email 2026-11-20\n\nChanged on the board by N-Mac 2026-11-25: was start 16:00." }),
      ],
      MONDAY,
      TZ,
    );
    expect(data.today.tasks[0]!.note).toBe("Number on the fridge");
    expect(data.today.events[0]).toMatchObject({ note: "Bring the red bag", boardNotes: ["leave early (Kitchen, 25 Nov)"] });
    expect(data.today.events[1]!.note).toBe("");
  });
});

describe("who sent it (#184)", () => {
  it("is read from an item Family Board made, never from a person's own", () => {
    const line = "Sent by Alex from ChatGPT, Monday 2026-11-23.";
    const data = buildBoardData(
      [
        t({ id: "mine", title: "Ours", dueDate: "2026-11-23", createdByService: true, notes: `Bring trainers\n${line}` }),
        t({ id: "theirs", title: "Theirs", dueDate: "2026-11-23", createdByService: false, notes: line }),
      ],
      [e({ id: "ev", title: "Disco", startTime: "18:00", createdByService: true, details: `£3 entry\n\nSaid to Alexa, Monday 2026-11-23.` })],
      MONDAY,
      TZ,
    );
    const byId = Object.fromEntries(data.today.tasks.map((i) => [i.id, i]));
    expect(byId.mine).toMatchObject({ source: "From Alex, via ChatGPT", note: "Bring trainers" });
    expect(byId.theirs!.source).toBeNull();
    expect(data.today.events[0]).toMatchObject({ source: "Via Alexa", note: "£3 entry" });
  });
});

describe("dates in London", () => {
  const day = (now: string) => {
    const d = buildBoardData([], [], new Date(now), TZ);
    return { today: d.today.date, tomorrow: d.tomorrow.date, firstOfWeek: d.week[0]!.date, lastOfWeek: d.week[6]!.date };
  };

  it("is already tomorrow at 23:30 UTC in summer (00:30 BST)", () => {
    expect(day("2026-06-14T23:30:00Z").today).toBe("2026-06-15");
  });

  it("is still today at 23:30 UTC in winter (GMT)", () => {
    expect(day("2026-12-14T23:30:00Z").today).toBe("2026-12-14");
  });

  it("turns over at London midnight on the night the clocks go back", () => {
    // Clocks go back at 01:00 UTC on Sunday 25 October 2026.
    expect(day("2026-10-24T22:59:00Z").today).toBe("2026-10-24"); // 23:59 BST
    expect(day("2026-10-24T23:00:00Z").today).toBe("2026-10-25"); // 00:00 BST
    expect(day("2026-10-25T01:30:00Z")).toEqual({ today: "2026-10-25", tomorrow: "2026-10-26", firstOfWeek: "2026-10-27", lastOfWeek: "2026-11-02" });
  });

  it("turns over at London midnight on the night the clocks go forward", () => {
    // Clocks go forward at 01:00 UTC on Sunday 29 March 2026.
    expect(day("2026-03-28T23:59:00Z").today).toBe("2026-03-28"); // 23:59 GMT
    expect(day("2026-03-29T00:00:00Z").today).toBe("2026-03-29");
    expect(day("2026-03-29T23:00:00Z").today).toBe("2026-03-30"); // 00:00 BST
    expect(day("2026-03-27T12:00:00Z")).toEqual({ today: "2026-03-27", tomorrow: "2026-03-28", firstOfWeek: "2026-03-29", lastOfWeek: "2026-04-04" });
  });
});

describe("BoardDataService", () => {
  it("caches for 30 seconds, and clear() drops the cache", async () => {
    let now = MONDAY;
    const tasks = new FakeTaskStore();
    let reads = 0;
    const listOpen = tasks.listOpen.bind(tasks);
    tasks.listOpen = async () => {
      reads++;
      return listOpen();
    };
    const svc = new BoardDataService({ tasks, calendar: new FakeCalendarStore(), timeZone: TZ, log: memoryLogger(), now: () => now });
    await svc.get();
    now = new Date(MONDAY.getTime() + 29_000);
    await svc.get();
    expect(reads).toBe(1);
    now = new Date(MONDAY.getTime() + 31_000);
    await svc.get();
    expect(reads).toBe(2);
    svc.clear();
    await svc.get();
    expect(reads).toBe(3);
  });

  it("reads Proposed events beyond six months too, for Needs sorting and the Inbox, and shows them nowhere else (#206)", async () => {
    const calendar = new FakeCalendarStore();
    calendar.events.push(
      e({ title: "Term 1 starts", date: "2027-09-06", proposed: true, createdByService: true }),
      e({ title: "Term 2 starts", date: "2027-11-01", proposed: false, createdByService: true }),
      e({ title: "Nativity", date: "2026-12-08", proposed: true, createdByService: true }),
    );
    const svc = new BoardDataService({ tasks: new FakeTaskStore(), calendar, timeZone: TZ, log: memoryLogger(), now: () => MONDAY });
    const data = await svc.get();
    expect(titles(data.needsSorting)).toEqual(["Nativity", "Term 1 starts"]);
    expect(titles(data.openItems)).toEqual(["Nativity", "Term 1 starts"]);
    expect(data.calendar.flatMap((d) => titles(d.events))).toEqual(["Nativity"]);
  });

  it("shows the usual board if Proposed events further ahead can't be read (#206)", async () => {
    const calendar = new FakeCalendarStore();
    calendar.events.push(e({ title: "Nativity", date: "2026-12-08", proposed: true }));
    calendar.listProposedAfter = async () => {
      throw new Error("503");
    };
    const log = memoryLogger();
    const svc = new BoardDataService({ tasks: new FakeTaskStore(), calendar, timeZone: TZ, log, now: () => MONDAY });
    const data = await svc.get();
    expect(data.unavailable).toEqual([]);
    expect(titles(data.needsSorting)).toEqual(["Nativity"]);
    expect(log.lines[0]).toMatchObject({ severity: "WARNING", message: "board.later_proposed_unavailable" });
  });

  it("shows what it can when the calendar is unavailable, and doesn't cache that", async () => {
    const calendar = new FakeCalendarStore();
    calendar.listBetween = async () => {
      throw new Error("403");
    };
    const tasks = new FakeTaskStore();
    await tasks.add({ title: "Milk", dueDate: null, project: "Shopping", about: null, assignee: null, notes: "" }, { proposed: false });
    const log = memoryLogger();
    const svc = new BoardDataService({ tasks, calendar, timeZone: TZ, log, now: () => MONDAY });
    const data = await svc.get();
    expect(data.unavailable).toEqual(["calendar"]);
    expect(titles(data.shopping)).toEqual(["Milk"]);
    expect(log.lines[0]).toMatchObject({ severity: "ERROR", message: "board.calendar_unavailable" });
  });
});
