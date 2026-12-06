import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { ActivityEntry } from "../src/activity/log.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth, csrfTokenFor } from "../src/board/auth.js";
import { BoardDataService } from "../src/board/data.js";
import { BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { memoryLogger } from "../src/log.js";
import { event, FakeCalendarStore, FakeTaskStore, fixedRules, task, withoutTapFeedback } from "./fakes.js";

/** Making a task into a calendar event, or an event into a task, from the board (#162). */

const MONDAY = new Date("2026-11-23T09:00:00Z");

class MemoryState implements VersionedStore<BoardState> {
  value = emptyBoardState();
  generation = 1;
  async load() {
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: BoardState, generation: string) {
    if (generation !== String(this.generation)) return null;
    this.value = structuredClone(value);
    return String(++this.generation);
  }
}

async function setup() {
  const clock = { now: MONDAY };
  const now = () => clock.now;
  const key = base32Decode(newSecret())!;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const state = new BoardStateService(new MemoryState(), now);
  const recorded: ActivityEntry[] = [];
  const data = new BoardDataService({ tasks, calendar, timeZone: "Europe/London", log, now, rules: fixedRules("") });
  const actions = new BoardActions({
    tasks, calendar, state, log, now, onChange: () => data.clear(), timeZone: "Europe/London",
    activity: { record: async (entries: ActivityEntry[]) => void recorded.push(...entries) } as never,
  });
  const app = createApp({
    board: { auth: new BoardAuth({ state, totpKey: key, log, now }), data, actions, log, timeZone: "Europe/London", now, people: ["Sam", "Alex"] },
  });
  const code = totp(key, MONDAY);
  const login = await app.request("/board/login", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ name: "Kitchen", entered: code.slice(0, 5), key: code[5]! }).toString(),
  });
  const cookie = /fb_session=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")![1]!;
  const csrf = csrfTokenFor(cookie);
  const get = (path: string) => app.request(path, { headers: { Cookie: `fb_session=${cookie}` } });
  const form = (action: string, fields: [string, string][]) =>
    app.request(`/board/actions/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
      body: new URLSearchParams([["_csrf", csrf], ...fields]).toString(),
    });
  /** Preview, then the stamp and hidden fields its Convert button sends. */
  const preview = async (fields: [string, string][]) => {
    const res = await form("convert-preview", fields);
    const html = await res.text();
    const stamp = /name="stamp" value="([0-9a-f]{32})"/.exec(html)?.[1];
    return { res, html, stamp };
  };
  /** Preview and Convert, as the two pages would. */
  const convert = async (fields: [string, string][]) => {
    const p = await preview(fields);
    expect(p.stamp).toBeDefined();
    return form("convert", [...fields, ["stamp", p.stamp!]]);
  };
  const api = (action: string, body: Record<string, string>) =>
    app.request(`/board/api/actions/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf, Cookie: `fb_session=${cookie}` },
      body: JSON.stringify(body),
    });
  const later = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  return { tasks, calendar, log, recorded, get, form, api, preview, convert, later, state };
}

const t = (over: Partial<ReturnType<typeof task>> = {}) => {
  const { inferred: _i, assumed: _a, rule: _r, forEvent: _f, ...rest } = task(over);
  return rest;
};
const ev = (over: Partial<ReturnType<typeof event>> = {}) => {
  const { inferred: _i, assumed: _a, ...rest } = event(over);
  return rest;
};

describe("making a task into a calendar event", () => {
  it("offers it behind a task's title, previews it, then makes the event and ticks the task off", async () => {
    const s = await setup();
    const item = s.tasks.addByPerson(t({ title: "Dentist for Jo", project: "Kids", dueDate: "2026-11-26", about: "Jo", notes: "Bring the red book" }));
    await s.tasks.addComment(item.id, "Note from the board (Kitchen, 22 Nov): ask about braces");
    await s.tasks.addComment(item.id, "Sam is doing this (said on the board)");
    s.tasks.dueTimes[item.id] = "15:30";

    const html = await (await s.get("/board/tasks")).text();
    const link = /<a class="title tap" href="([^"]+)">Dentist for Jo<\/a>/.exec(html)![1]!.replace(/&amp;/g, "&");
    expect(link).toContain("convert");
    expect(await (await s.get(link)).text()).toContain("Make it an event");

    const page = await (await s.get(`/board/convert?kind=task&id=${item.id}&back=/tasks`)).text();
    expect(page).toContain('type="date" name="date" value="2026-11-26"');
    expect(page).toContain('name="startTime" value="15:30"');
    expect(page).toContain('action="/board/actions/convert-preview"');
    expect(withoutTapFeedback(page)).not.toContain("<script");

    const fields: [string, string][] = [["kind", "task"], ["id", item.id], ["back", "/tasks"], ["date", "2026-11-26"], ["startTime", "15:30"], ["endTime", "16:00"]];
    const p = await s.preview(fields);
    expect(p.html).toContain("A calendar event");
    expect(p.html).toContain("Thu 26 Nov");
    expect(p.html).toContain("15:30–16:00");
    expect(p.html).toContain("ticked off in Todoist");
    expect(p.html).toContain('action="/board/actions/convert"');
    // Nothing yet.
    expect(s.calendar.events).toHaveLength(0);
    expect(await s.tasks.get(item.id)).not.toBeNull();

    const res = await s.form("convert", [...fields, ["stamp", p.stamp!]]);
    const made = s.calendar.events[0]!;
    expect(res.headers.get("location")).toBe(`/board/tasks?msg=converted-event&unconvert=${made.id}&kind=event`);
    expect(made).toMatchObject({ title: "Dentist for Jo", date: "2026-11-26", startTime: "15:30", endTime: "16:00", location: null, about: "Jo", proposed: false });
    // A person's task becomes a person's event, so the automated jobs still can't touch it.
    expect(made.createdByService).toBe(false);
    expect(made.details).toContain("Bring the red book");
    expect(made.details).toContain("Note from the board (Kitchen, 22 Nov): ask about braces");
    expect(made.details).toContain("Comment: Sam is doing this (said on the board)");
    expect(made.details).toContain("Was a task in Kids, made into an event on the board (Kitchen, 23 Nov).");
    // The task is ticked off, with a comment saying where it went.
    expect(await s.tasks.get(item.id)).toBeNull();
    expect(s.tasks.comments.at(-1)).toEqual({ id: item.id, text: "Made into a calendar event on the board (Kitchen, 23 Nov)." });

    const after = await (await s.get(res.headers.get("location")!)).text();
    expect(after).toContain("Made into a calendar event.");
    expect(after).toContain('action="/board/actions/unconvert"');
    expect(s.recorded.map((r) => [r.action, r.item.kind, r.reason])).toEqual([["converted", "event", "Made into an event on the board"]]);
  });

  it("makes an all-day event when the times are blank, and keeps Family Board's own task Family Board's and Proposed", async () => {
    const s = await setup();
    const item = await s.tasks.add(t({ title: "Book fair", project: "Kids", assignee: "Alex" }), { proposed: true });
    const res = await s.convert([["kind", "task"], ["id", item.id], ["date", "2026-11-27"], ["startTime", ""], ["endTime", ""]]);
    expect(res.headers.get("location")).toContain("msg=converted-event");
    const made = s.calendar.events[0]!;
    expect(made).toMatchObject({ startTime: null, endTime: null, proposed: true, createdByService: true });
    expect(made.details).toContain("For: Alex");
  });

  it("asks again for a day, or a start time before the end time", async () => {
    const s = await setup();
    const item = s.tasks.addByPerson(t({ project: "Home" }));
    for (const when of [[["date", ""]], [["date", "2026-02-30"]], [["date", "2026-11-26"], ["endTime", "10:00"]], [["date", "2026-11-26"], ["startTime", "11:00"], ["endTime", "10:00"]]] as [string, string][][]) {
      const res = await s.form("convert-preview", [["kind", "task"], ["id", item.id], ...when]);
      expect(res.status).toBe(422);
      expect(await res.text()).toContain("Pick a day. An end time needs a start time before it.");
    }
    expect(s.calendar.events).toHaveLength(0);
  });
});

describe("making an event into a task", () => {
  it("asks which list, then makes the task with the time and place in its notes, and deletes the event to the bin", async () => {
    const s = await setup();
    const item = await s.calendar.add(ev({ title: "Parents' evening", date: "2026-11-25", startTime: "18:00", endTime: "18:30", location: "School hall", about: "Jo", details: "Sign up online" }), { proposed: true });

    const html = await (await s.get("/board/calendar")).text();
    expect(html).toContain(`/board/item?kind=event&amp;id=${item.id}&amp;back=%2Fcalendar&amp;do=note,about,convert`);
    const page = await (await s.get(`/board/convert?kind=event&id=${item.id}&back=/calendar`)).text();
    expect(page).toContain("Make it a task");
    for (const p of ["Admin", "Home", "Kids"]) expect(page).toContain(`name="project" value="${p}"`);
    expect(page).not.toContain("Shopping");

    const p = await s.preview([["kind", "event"], ["id", item.id], ["back", "/calendar"], ["project", "Kids"]]);
    expect(p.html).toContain("A task in Kids");
    expect(p.html).toContain("Google keeps it in its bin");
    expect(s.tasks.tasks).toHaveLength(0);

    const res = await s.form("convert", [["kind", "event"], ["id", item.id], ["back", "/calendar"], ["project", "Kids"], ["stamp", p.stamp!]]);
    const made = s.tasks.tasks[0]!;
    expect(res.headers.get("location")).toBe(`/board/calendar?msg=converted-task&unconvert=${made.id}&kind=task`);
    expect(made).toMatchObject({ title: "Parents' evening", dueDate: "2026-11-25", project: "Kids", about: "Jo", assignee: null, proposed: true, createdByService: true });
    expect(made.notes).toContain("Sign up online");
    expect(made.notes).toContain("When: 18:00–18:30");
    expect(made.notes).toContain("Where: School hall");
    expect(made.notes).toContain("Was a calendar event, made into a task on the board (Kitchen, 23 Nov).");
    expect(s.calendar.removed).toEqual([item.id]);
    expect(s.calendar.bin.map((e) => e.id)).toEqual([item.id]);
  });

  it("converts a person's event, and the task it makes is theirs", async () => {
    const s = await setup();
    const item = s.calendar.addByPerson(ev({ title: "Haircut", date: "2026-11-25" }));
    const res = await s.convert([["kind", "event"], ["id", item.id], ["project", "Home"]]);
    expect(res.headers.get("location")).toContain("msg=converted-task");
    expect(s.tasks.tasks[0]).toMatchObject({ project: "Home", createdByService: false, proposed: false });
    expect(await s.calendar.get(item.id)).toBeNull();
  });

  it("refuses Shopping or anything outside Admin, Home and Kids as the list", async () => {
    const s = await setup();
    const item = s.calendar.addByPerson(ev());
    for (const project of ["Shopping", "Work", ""]) {
      const res = await s.form("convert-preview", [["kind", "event"], ["id", item.id], ["project", project]]);
      expect(res.status).toBe(422);
      expect(await res.text()).toContain("Pick Admin, Home or Kids.");
    }
  });
});

describe("what can't be converted", () => {
  it("never Shopping, and nothing outside the family's lists", async () => {
    const s = await setup();
    const milk = s.tasks.addByPerson(t({ title: "Milk", project: "Shopping" }));
    expect(await (await s.get("/board/shopping")).text()).not.toContain("/board/convert");
    expect((await s.get(`/board/convert?kind=task&id=${milk.id}`)).headers.get("location")).toBe("/board?msg=not-allowed");
    const res = await s.form("convert-preview", [["kind", "task"], ["id", milk.id], ["date", "2026-11-26"]]);
    expect(res.headers.get("location")).toBe("/board?msg=not-allowed");
  });

  it("refuses repeating items, subtasks, prep tasks, linked events and events over several days, with a reason", async () => {
    const s = await setup();
    const repeats = s.tasks.addByPerson(t({ project: "Home" }));
    s.tasks.recurring.add(repeats.id);
    const parent = s.tasks.addByPerson(t({ project: "Home" }));
    const child = s.tasks.addByPerson(t({ project: "Home" }));
    s.tasks.parents[child.id] = parent.id;
    const main = await s.calendar.add(ev({ date: "2026-11-25" }), { proposed: false });
    const prep = await s.tasks.add(t({ project: "Kids" }), { proposed: false, forEventId: main.id });
    const withLinked = await s.calendar.add(ev({ date: "2026-11-25" }), { proposed: false });
    const linked = await s.calendar.add(ev({ date: "2026-11-25" }), { proposed: false, forEventId: withLinked.id });
    const repeating = s.calendar.addByPerson(ev());
    s.calendar.events.find((e) => e.id === repeating.id)!.recurring = true;
    const holidays = s.calendar.addByPerson(ev({ date: "2026-12-19" }));
    s.calendar.events.find((e) => e.id === holidays.id)!.lastDate = "2027-01-04";

    const cases: [string, string, string][] = [
      ["task", repeats.id, "convert-repeats"],
      ["task", parent.id, "convert-part"],
      ["task", child.id, "convert-part"],
      ["task", prep.id, "convert-linked"],
      ["event", main.id, "convert-linked"],
      ["event", withLinked.id, "convert-linked"],
      ["event", linked.id, "convert-linked"],
      ["event", repeating.id, "convert-repeats"],
      ["event", holidays.id, "convert-days"],
    ];
    for (const [kind, id, msg] of cases) {
      expect((await s.get(`/board/convert?kind=${kind}&id=${id}&back=/tasks`)).headers.get("location")).toBe(`/board/tasks?msg=${msg}`);
      const res = await s.form("convert", [["kind", kind], ["id", id], ["date", "2026-11-26"], ["project", "Home"], ["stamp", "0".repeat(32)]]);
      expect(res.headers.get("location")).toBe(`/board?msg=${msg}`);
    }
    expect(s.calendar.events).toHaveLength(5);
    expect(s.tasks.tasks.filter((x) => !x.completed)).toHaveLength(4);
    const shown = await (await s.get("/board/tasks?msg=convert-repeats")).text();
    expect(shown).toContain("It repeats, so it can&#39;t be converted on the board.");
  });

  it("refuses when the item has changed since the preview, and writes nothing", async () => {
    const s = await setup();
    const item = s.tasks.addByPerson(t({ project: "Home" }));
    const fields: [string, string][] = [["kind", "task"], ["id", item.id], ["date", "2026-11-26"]];
    const p = await s.preview(fields);
    await s.tasks.editOnBoard(item.id, { title: "Something else" });
    const res = await s.form("convert", [...fields, ["stamp", p.stamp!]]);
    expect(res.headers.get("location")).toBe("/board?msg=stale");
    // A comment added since counts too.
    const q = await s.preview(fields);
    await s.tasks.addComment(item.id, "and the forms");
    expect((await s.form("convert", [...fields, ["stamp", q.stamp!]])).headers.get("location")).toBe("/board?msg=stale");
    // So does a different day from the one previewed.
    const r = await s.preview(fields);
    expect((await s.form("convert", [["kind", "task"], ["id", item.id], ["date", "2026-11-27"], ["stamp", r.stamp!]])).headers.get("location")).toBe("/board?msg=stale");
    expect(s.calendar.events).toHaveLength(0);
    expect(await s.tasks.get(item.id)).not.toBeNull();
  });
});

describe("never losing the item", () => {
  it("leaves the original as it was when the new one can't be saved", async () => {
    const s = await setup();
    const item = s.tasks.addByPerson(t({ project: "Home" }));
    const p = await s.preview([["kind", "task"], ["id", item.id], ["date", "2026-11-26"]]);
    s.calendar.failWith = new Error("calendar down");
    const res = await s.form("convert", [["kind", "task"], ["id", item.id], ["date", "2026-11-26"], ["stamp", p.stamp!]]);
    expect(res.headers.get("location")).toBe("/board?msg=failed");
    expect(await s.tasks.get(item.id)).not.toBeNull();
    expect(s.tasks.comments).toHaveLength(0);
  });

  it("takes the new one off again when the original can't be taken away, so it isn't there twice", async () => {
    const s = await setup();
    const item = s.tasks.addByPerson(t({ project: "Home" }));
    const p = await s.preview([["kind", "task"], ["id", item.id], ["date", "2026-11-26"]]);
    s.tasks.failComplete = new Error("todoist down");
    const res = await s.form("convert", [["kind", "task"], ["id", item.id], ["date", "2026-11-26"], ["stamp", p.stamp!]]);
    expect(res.headers.get("location")).toBe("/board?msg=failed");
    expect(await s.tasks.get(item.id)).not.toBeNull();
    expect(s.calendar.events).toHaveLength(0);

    const e = s.calendar.addByPerson(ev({ date: "2026-11-25" }));
    const q = await s.preview([["kind", "event"], ["id", e.id], ["project", "Home"]]);
    s.calendar.failRemove = new Error("calendar down");
    const res2 = await s.form("convert", [["kind", "event"], ["id", e.id], ["project", "Home"], ["stamp", q.stamp!]]);
    expect(res2.headers.get("location")).toBe("/board?msg=failed");
    expect(await s.calendar.get(e.id)).not.toBeNull();
    expect(s.tasks.deleted).toHaveLength(1);
    expect(s.tasks.tasks.filter((x) => x.title === e.title)).toHaveLength(0);
  });
});

describe("Undo", () => {
  it("brings the task back and takes the event off, for 10 minutes", async () => {
    const s = await setup();
    const item = s.tasks.addByPerson(t({ title: "Pay 4471", project: "Admin" }));
    await s.convert([["kind", "task"], ["id", item.id], ["date", "2026-11-26"]]);
    const made = s.calendar.events[0]!;
    const res = await s.form("unconvert", [["kind", "event"], ["id", made.id], ["back", "/tasks"]]);
    expect(res.headers.get("location")).toBe("/board/tasks?msg=done");
    expect(await s.tasks.get(item.id)).not.toBeNull();
    expect(await s.calendar.get(made.id)).toBeNull();
    // Used up.
    expect((await s.form("unconvert", [["kind", "event"], ["id", made.id]])).headers.get("location")).toBe("/board?msg=too-late");
    expect(JSON.stringify(s.log.lines)).not.toContain("4471");
  });

  it("brings a person's event back and takes the task off", async () => {
    const s = await setup();
    const item = s.calendar.addByPerson(ev({ date: "2026-11-25" }));
    await s.convert([["kind", "event"], ["id", item.id], ["project", "Home"]]);
    const made = s.tasks.tasks[0]!;
    expect((await s.form("unconvert", [["kind", "task"], ["id", made.id]])).headers.get("location")).toBe("/board?msg=done");
    expect(await s.calendar.get(item.id)).toMatchObject({ id: item.id, createdByService: false });
    expect(s.tasks.deleted).toEqual([made.id]);
  });

  it("is refused after 10 minutes, or when someone has changed the new one since", async () => {
    const s = await setup();
    const a = s.tasks.addByPerson(t({ project: "Home" }));
    await s.convert([["kind", "task"], ["id", a.id], ["date", "2026-11-26"]]);
    const madeA = s.calendar.events[0]!;
    s.later(11 * 60_000);
    expect((await s.form("unconvert", [["kind", "event"], ["id", madeA.id]])).headers.get("location")).toBe("/board?msg=too-late");
    expect(await s.calendar.get(madeA.id)).not.toBeNull();

    const b = s.tasks.addByPerson(t({ project: "Home" }));
    await s.convert([["kind", "task"], ["id", b.id], ["date", "2026-11-26"]]);
    const madeB = s.calendar.events[1]!;
    await s.calendar.appendNote(madeB.id, "Bring snacks");
    expect((await s.form("unconvert", [["kind", "event"], ["id", madeB.id]])).headers.get("location")).toBe("/board?msg=convert-stale");
    expect(await s.calendar.get(madeB.id)).not.toBeNull();
    expect(await s.tasks.get(b.id)).toBeNull();
  });
});

describe("from the row, without leaving the board (the island's JSON calls)", () => {
  it("starts, previews, converts and undoes an event into a task", async () => {
    const s = await setup();
    const item = s.calendar.addByPerson(ev({ title: "Blue bin", date: "2026-11-25", startTime: "07:00" }));
    const start = await (await s.api("convert-start", { kind: "event", id: item.id })).json();
    expect(start).toEqual({ ok: true, outcome: "done", convertStart: { date: null, startTime: null, projects: ["Admin", "Home", "Kids"] } });

    const p = await (await s.api("convert-preview", { kind: "event", id: item.id, project: "Home" })).json();
    expect(p.convertPreview.input).toEqual({ project: "Home" });
    expect(p.convertPreview.lines).toContainEqual({ label: "Becomes", value: "A task in Home" });
    expect(s.tasks.tasks).toHaveLength(0);

    const done = await (await s.api("convert", { kind: "event", id: item.id, ...p.convertPreview.input, stamp: p.convertPreview.stamp })).json();
    const made = s.tasks.tasks[0]!;
    expect(done).toEqual({ ok: true, outcome: "done", id: made.id, undo: { action: "unconvert", id: made.id, kind: "task" } });
    expect(made.notes).toContain("When: 07:00");
    expect(await s.calendar.get(item.id)).toBeNull();

    expect((await (await s.api("unconvert", { kind: "task", id: made.id })).json()).outcome).toBe("done");
    expect(await s.calendar.get(item.id)).not.toBeNull();
    expect(s.tasks.tasks).toHaveLength(0);
  });

  it("starts a task from its due day and time, and gives a reason when it can't", async () => {
    const s = await setup();
    const item = s.tasks.addByPerson(t({ project: "Home", dueDate: "2026-11-26" }));
    s.tasks.dueTimes[item.id] = "09:15";
    expect((await (await s.api("convert-start", { kind: "task", id: item.id })).json()).convertStart).toMatchObject({ date: "2026-11-26", startTime: "09:15" });
    const bad = await s.api("convert-preview", { kind: "task", id: item.id, date: "2026-11-26", endTime: "10:00" });
    expect(bad.status).toBe(422);
    expect((await bad.json()).reason).toBe("Pick a day. An end time needs a start time before it.");
    s.tasks.recurring.add(item.id);
    const refused = await s.api("convert-start", { kind: "task", id: item.id });
    expect(refused.status).toBe(403);
    expect((await refused.json()).reason).toBe("It repeats, so it can't be converted on the board.");
  });

  it("refuses a body it doesn't expect, and Convert without a stamp", async () => {
    const s = await setup();
    const item = s.tasks.addByPerson(t({ project: "Home" }));
    expect((await s.api("convert-preview", { kind: "task", id: item.id, date: "2026-11-26", text: "make it Tuesday" })).status).toBe(400);
    expect((await s.api("convert", { kind: "task", id: item.id, date: "2026-11-26" })).status).toBe(400);
    expect((await s.api("convert", { kind: "task", id: "../x", date: "2026-11-26", stamp: "a".repeat(32) })).status).toBe(400);
    expect(s.calendar.events).toHaveLength(0);
  });
});
