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

/** Moving a task between Admin, Home and Kids from the board (#168). */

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
  const api = (action: string, body: Record<string, string>) =>
    app.request(`/board/api/actions/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf, Cookie: `fb_session=${cookie}` },
      body: JSON.stringify(body),
    });
  const later = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  return { app, tasks, calendar, log, recorded, get, form, api, later, state };
}


const t = (over: Partial<ReturnType<typeof task>> = {}) => {
  const { inferred: _i, assumed: _a, rule: _r, forEvent: _f, ...rest } = task(over);
  return rest;
};

describe("moving a task between Admin, Home and Kids, from the board", () => {
  it("moves a service-made task and a person's, and nothing else on them changes", async () => {
    const s = await setup();
    const ours = await s.tasks.add(t({ title: "Book flu jab", project: "Home", notes: "Ring the surgery", dueDate: "2026-11-25" }), { proposed: true });
    const theirs = s.tasks.addByPerson(t({ title: "Renew passport", project: "Kids", about: "Jo" }));
    for (const item of [ours, theirs]) {
      const before = (await s.tasks.get(item.id))!;
      const res = await s.api("move", { kind: "task", id: item.id, project: "Admin" });
      expect(await res.json()).toEqual({ ok: true, outcome: "done", undo: { action: "unmove", id: item.id, kind: "task" } });
      const { project, updatedAt: _u, ...rest } = (await s.tasks.get(item.id))!;
      const { project: _p, updatedAt: _w, ...was } = before;
      expect(project).toBe("Admin");
      expect(rest).toEqual(was);
    }
    expect(s.tasks.edits).toEqual([]);
    expect(s.tasks.comments).toEqual([]);
  });

  it("says nothing to do when it's already there", async () => {
    const s = await setup();
    const item = s.tasks.addByPerson(t({ project: "Home" }));
    expect((await (await s.api("move", { kind: "task", id: item.id, project: "Home" })).json()).outcome).toBe("nothing-to-do");
    expect(s.tasks.moves).toEqual([]);
  });

  it("never moves into or out of Shopping, or an event, or to a project it doesn't know", async () => {
    const s = await setup();
    const milk = s.tasks.addByPerson(t({ title: "Milk", project: "Shopping" }));
    const item = s.tasks.addByPerson(t({ project: "Home" }));
    expect((await s.api("move", { kind: "task", id: milk.id, project: "Home" })).status).toBe(403);
    expect((await s.api("move", { kind: "task", id: item.id, project: "Shopping" })).status).toBe(400);
    expect((await s.api("move", { kind: "task", id: item.id, project: "Inbox" })).status).toBe(400);
    expect((await s.api("move", { kind: "task", id: item.id })).status).toBe(400);
    expect((await s.form("move", [["kind", "task"], ["id", item.id], ["project", "Shopping"]])).status).toBe(400);
    const e = s.calendar.addByPerson(event({ title: "Dentist" }));
    expect((await s.api("move", { kind: "event", id: e.id, project: "Home" })).status).toBe(403);
    expect(s.tasks.moves).toEqual([]);
  });

  it("works with JavaScript off: the row's actions, the Move to page, then a plain form", async () => {
    const s = await setup();
    const item = s.tasks.addByPerson(t({ title: "Swimming kit", project: "Home" }));
    const html = await (await s.get("/board/tasks")).text();
    const link = /<a class="title tap" href="([^"]+)">Swimming kit<\/a>/.exec(html)![1]!.replace(/&amp;/g, "&");
    expect(link).toContain("move");
    const actions = await (await s.get(link)).text();
    expect(actions).toContain(`/board/move?kind=task&amp;id=${item.id}`);
    const page = await (await s.get(`/board/move?kind=task&id=${item.id}&back=/tasks`)).text();
    expect(page).toContain('action="/board/actions/move"');
    expect(page).toContain('value="Admin"');
    expect(page).toContain('value="Kids"');
    // Not where it is already, and never Shopping.
    expect(page).not.toContain('name="project" value="Home"');
    expect(page).not.toContain("Shopping");
    expect(withoutTapFeedback(page)).not.toContain("<script");

    const res = await s.form("move", [["kind", "task"], ["id", item.id], ["back", "/tasks"], ["project", "Kids"]]);
    expect(res.headers.get("location")).toBe(`/board/tasks?msg=moved-kids&unmove=${item.id}`);
    expect((await s.tasks.get(item.id))!.project).toBe("Kids");
    const after = await (await s.get(res.headers.get("location")!)).text();
    expect(after).toContain("Moved to Kids.");
    expect(after).toContain('action="/board/actions/unmove"');
  });

  it("offers no Move to on Shopping items", async () => {
    const s = await setup();
    s.tasks.addByPerson(t({ title: "Milk", project: "Shopping" }));
    const html = await (await s.get("/board/shopping")).text();
    expect(html).not.toContain("/board/move");
    const milk = s.tasks.tasks[0]!;
    expect((await s.get(`/board/move?kind=task&id=${milk.id}`)).headers.get("location")).toContain("msg=not-allowed");
  });

  it("Undo puts it back for 10 minutes, and only if nobody moved it since", async () => {
    const s = await setup();
    const item = s.tasks.addByPerson(t({ project: "Home" }));
    await s.api("move", { kind: "task", id: item.id, project: "Kids" });
    expect((await (await s.api("unmove", { kind: "task", id: item.id })).json()).outcome).toBe("done");
    expect((await s.tasks.get(item.id))!.project).toBe("Home");
    // Its Undo is used up.
    expect((await s.api("unmove", { kind: "task", id: item.id })).status).toBe(409);

    await s.api("move", { kind: "task", id: item.id, project: "Kids" });
    // Someone moves it again (in Todoist): that stays.
    await s.tasks.moveOnBoard(item.id, "Admin");
    expect((await s.api("unmove", { kind: "task", id: item.id })).status).toBe(409);
    expect((await s.tasks.get(item.id))!.project).toBe("Admin");
    await s.api("move", { kind: "task", id: item.id, project: "Home" });
    await s.tasks.moveOnBoard(item.id, "Kids");
    const refused = await s.form("unmove", [["kind", "task"], ["id", item.id]]);
    expect(refused.headers.get("location")).toContain("msg=move-stale");

    await s.api("move", { kind: "task", id: item.id, project: "Home" });
    s.later(11 * 60_000);
    expect((await s.api("unmove", { kind: "task", id: item.id })).status).toBe(409);
    expect((await s.tasks.get(item.id))!.project).toBe("Home");
  });

  it("records 'Moved on the board' and keeps task titles out of the logs", async () => {
    const s = await setup();
    const item = s.tasks.addByPerson(t({ title: "Pay 4471", project: "Home" }));
    await s.api("move", { kind: "task", id: item.id, project: "Admin" });
    expect(s.recorded.map((r) => [r.action, r.reason, r.source])).toEqual([["project_changed", "Moved on the board", { type: "board", label: "Kitchen" }]]);
    expect(JSON.stringify(s.log.lines)).not.toContain("4471");
  });
});
