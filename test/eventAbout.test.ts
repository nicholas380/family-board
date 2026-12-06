import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { ActivityEntry } from "../src/activity/log.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth, csrfTokenFor } from "../src/board/auth.js";
import { BoardDataService } from "../src/board/data.js";
import { BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { memoryLogger } from "../src/log.js";
import { event, FakeCalendarStore, FakeTaskStore, fixedRules, withoutTapFeedback } from "./fakes.js";

/** "Who's it about?" on an existing event (#132). */

const MONDAY = new Date("2026-11-23T09:00:00Z");
// The household comes from the Doc's colour lines, never from code.
const RULES = ["Board settings", "Colour for Jo: blue", "Colour for Robin: orange", "Colour for Sam: green", "Colour for Alex: purple"].join("\n");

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

async function setup(options: { rules?: string } = {}) {
  const clock = { now: MONDAY };
  const now = () => clock.now;
  const key = base32Decode(newSecret())!;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const state = new BoardStateService(new MemoryState(), now);
  const recorded: ActivityEntry[] = [];
  const data = new BoardDataService({ tasks, calendar, timeZone: "Europe/London", log, now, rules: fixedRules(options.rules ?? RULES) });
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

const NOTES = "Note from the board (Hall, 24 Nov): towel";

describe("who an event is about, from the board", () => {
  it("sets one name, then two, then clears it, on a service-made event and a person's", async () => {
    const s = await setup();
    const ours = await s.calendar.add(event({ title: "Swim", date: "2026-11-27", about: null }), { proposed: false });
    const theirs = s.calendar.addByPerson(event({ title: "Dentist", date: "2026-11-27" }));
    for (const e of [ours, theirs]) {
      expect((await s.api("about", { kind: "event", id: e.id, names: "Jo" })).status).toBe(200);
      expect((await s.calendar.get(e.id))!.about).toBe("Jo");
      await s.api("about", { kind: "event", id: e.id, names: "Robin,Jo" });
      // In the household's order, with the Doc's spelling.
      expect((await s.calendar.get(e.id))!.about).toBe("Jo, Robin");
      await s.api("about", { kind: "event", id: e.id, names: "" });
      expect((await s.calendar.get(e.id))!.about).toBeNull();
    }
    expect(s.calendar.aboutSets).toHaveLength(6);
  });

  it("changes nothing else on the event, and the automated markers stay", async () => {
    const s = await setup();
    const e = await s.calendar.add(event({ title: "Swim", date: "2026-11-27", startTime: "14:00", details: `Pool kit\n\n${NOTES}` }), { proposed: true });
    const before = await s.calendar.get(e.id);
    await s.api("about", { kind: "event", id: e.id, names: "Sam" });
    const { about, updatedAt, ...rest } = (await s.calendar.get(e.id))!;
    const { about: _a, updatedAt: _u, ...was } = before!;
    expect(about).toBe("Sam");
    expect(rest).toEqual(was);
    expect(rest.details).toContain(NOTES);
    expect(rest).toMatchObject({ proposed: true, createdByService: true });
    expect(s.calendar.edits).toEqual([]);
  });

  it("refuses names that aren't the household's, and tasks", async () => {
    const s = await setup();
    const e = s.calendar.addByPerson(event({ title: "Dentist" }));
    expect((await s.api("about", { kind: "event", id: e.id, names: "Mallory" })).status).toBe(400);
    expect((await s.api("about", { kind: "event", id: e.id })).status).toBe(400);
    expect((await s.form("about", [["kind", "event"], ["id", e.id], ["names", "Mallory"]])).status).toBe(400);
    const t = await s.tasks.add({ title: "x", dueDate: null, project: "Home", about: null, assignee: null, notes: "" }, { proposed: false });
    expect((await s.api("about", { kind: "task", id: t.id, names: "Jo" })).status).toBe(403);
    expect(s.calendar.aboutSets).toEqual([]);
  });

  it("takes the names from the Doc: with none in it, only the people with phones are offered", async () => {
    const s = await setup({ rules: "Nothing about colours" });
    const e = s.calendar.addByPerson(event({ title: "Dentist" }));
    expect((await s.api("about", { kind: "event", id: e.id, names: "Jo" })).status).toBe(400);
    expect((await s.api("about", { kind: "event", id: e.id, names: "Sam" })).status).toBe(200);
  });

  it("works with JavaScript off: the picker page, then a plain form with several ticks", async () => {
    const s = await setup();
    const e = s.calendar.addByPerson(event({ title: "Parents' evening", date: "2026-11-24", about: "Jo" }));
    const page = await (await s.get(`/board/about?kind=event&id=${e.id}&back=/calendar`)).text();
    expect(page).toContain('action="/board/actions/about"');
    for (const n of ["Jo", "Robin", "Sam", "Alex"]) expect(page).toContain(`value="${n}"`);
    expect(page).toMatch(/value="Jo" checked/);
    expect(page).not.toMatch(/value="Robin" checked/);
    expect(withoutTapFeedback(page)).not.toContain("<script");

    const res = await s.form("about", [["kind", "event"], ["id", e.id], ["back", "/calendar"], ["names", "Sam"], ["names", "Alex"]]);
    expect(res.headers.get("location")).toBe(`/board/calendar?msg=about&unabout=${e.id}`);
    expect((await s.calendar.get(e.id))!.about).toBe("Sam, Alex");
    // No ticks: nobody in particular.
    await s.form("about", [["kind", "event"], ["id", e.id]]);
    expect((await s.calendar.get(e.id))!.about).toBeNull();
  });

  it("shows the control on event rows and each person's colour", async () => {
    const s = await setup();
    s.calendar.addByPerson(event({ title: "Nativity", date: "2026-11-24", about: "Jo, Robin" }));
    s.calendar.addByPerson(event({ title: "Bins", date: "2026-11-24" }));
    const html = await (await s.get("/board/calendar?day=2026-11-24")).text();
    expect(html).toContain("Jo, Robin");
    // Behind the title (#151): the row's actions page links to the picker's page.
    const link = /<a class="title tap" href="([^"]+)">Nativity<\/a>/.exec(html)![1]!.replace(/&amp;/g, "&");
    expect(link).toContain("do=note,about");
    const actions = await (await s.get(link)).text();
    expect(actions).toContain("Who&#39;s it about");
    expect(actions).toContain("/board/about?kind=event");
    // Blue and orange from the Doc (their night shades, all day: #160), both as dots on the one row.
    expect(html).toMatch(/Nativity[\s\S]*?class="dot"[^>]*#8EA6FF[\s\S]*?class="dot"[^>]*#F2A06D/);
  });

  it("Undo puts the previous value back for 10 minutes, and only if nobody changed it since", async () => {
    const s = await setup();
    const e = s.calendar.addByPerson(event({ title: "Dentist", about: "Jo" }));
    const done = await (await s.api("about", { kind: "event", id: e.id, names: "Sam" })).json();
    expect(done).toEqual({ ok: true, outcome: "done", undo: { action: "unabout", id: e.id, kind: "event" } });
    expect((await (await s.api("unabout", { kind: "event", id: e.id })).json()).outcome).toBe("done");
    expect((await s.calendar.get(e.id))!.about).toBe("Jo");

    await s.api("about", { kind: "event", id: e.id, names: "Sam,Alex" });
    // Someone changes it again (in Google Calendar): that stays.
    await s.calendar.setAbout(e.id, "Robin");
    expect((await s.api("unabout", { kind: "event", id: e.id })).status).toBe(409);
    expect((await s.calendar.get(e.id))!.about).toBe("Robin");
    // Without JavaScript: it says why, and doesn't talk about a preview.
    await s.form("about", [["kind", "event"], ["id", e.id], ["names", "Sam"]]);
    await s.calendar.setAbout(e.id, "Robin");
    const refused = await s.form("unabout", [["kind", "event"], ["id", e.id]]);
    expect(refused.headers.get("location")).toContain("msg=about-stale");
    const page = await (await s.get(refused.headers.get("location")!)).text();
    expect(page).toContain("Someone changed who it");
    expect(page).not.toContain("since the preview");

    await s.api("about", { kind: "event", id: e.id, names: "Sam" });
    s.later(11 * 60_000);
    expect((await s.api("unabout", { kind: "event", id: e.id })).status).toBe(409);
    expect((await s.calendar.get(e.id))!.about).toBe("Sam");
  });

  it("records 'About changed on the board' and keeps event titles out of the logs", async () => {
    const s = await setup();
    const e = s.calendar.addByPerson(event({ title: "Dentist 4471" }));
    await s.api("about", { kind: "event", id: e.id, names: "Jo" });
    expect(s.recorded.map((r) => [r.action, r.reason, r.source])).toEqual([["about_changed", "About changed on the board", { type: "board", label: "Kitchen" }]]);
    await s.api("about", { kind: "event", id: e.id, names: "Jo" });
    expect(s.recorded).toHaveLength(1);
    expect(JSON.stringify(s.log.lines)).not.toContain("4471");
    expect(JSON.stringify(s.log.lines)).not.toContain("Jo");
  });
});
