import { transformSync } from "esbuild";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BoardActions } from "../src/board/actions.js";
import { buildAttention } from "../src/board/attention.js";
import { BoardAuth, csrfTokenFor } from "../src/board/auth.js";
import { buildBoardData, BoardDataService, CALENDAR_DAYS, CALENDAR_PAGE_DAYS, CALENDAR_PAGES, EVENTS_AHEAD_DAYS, type BoardData } from "../src/board/data.js";
import {
  colourFor,
  DEFAULT_SETTINGS,
  isDim,
  parseBoardSettings,
  resetSettingsWarnings,
  type BoardSettings,
} from "../src/board/settings.js";
import { BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { aboutColours, BOARD_CSS, BOARD_SCRIPT, personColour, rowView, type RowOptions } from "../src/board/view.js";
import { MOMENTS_SCRIPT, MOTION_CHECK_SCRIPT } from "../src/board/moments.js";
import { BOARD_CHROME_FLOOR } from "../src/board/browser.js";
import { NAV_SCRIPT } from "../src/board/nav.js";
import { SPEED_CHECK_SCRIPT } from "../src/board/speedCheck.js";
import { SCREENSAVER_SCRIPT } from "../src/board/screensaver.js";
import { ATTACHMENT_SCRIPT } from "../src/board/pages.js";
import type { BoardItem } from "../src/board/data.js";
import type { RulesSource, StoredEvent, StoredTask } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { event, FakeCalendarStore, FakeTaskStore, task } from "./fakes.js";

const TZ = "Europe/London";
// Monday 23 November 2026, 09:00 in London.
const MONDAY = new Date("2026-11-23T09:00:00Z");

// ---------------------------------------------------------------- settings

describe("board settings from the rules Doc", () => {
  it("uses the defaults when the Doc says nothing, warning once per setting", () => {
    resetSettingsWarnings();
    const log = memoryLogger();
    expect(parseBoardSettings("No board settings here.", log)).toEqual(DEFAULT_SETTINGS);
    parseBoardSettings("Still nothing.", log);
    const warnings = log.lines.filter((l) => l.message === "board.setting_default");
    expect(warnings.map((w) => w.fields?.setting).sort()).toEqual(["bedtime", "dimFrom", "dimUntil", "eveningCheck", "staleDays"]);
  });

  it("reads the Board settings lines, tolerating bullets, case and dots", () => {
    resetSettingsWarnings();
    const settings = parseBoardSettings(
      [
        "## Board settings",
        "  - Evening check: 17:30",
        "• bedtime: 9.15",
        "Needs sorting is stale after: 3 days",
        "Dim from: 22:00",
        "Dim until: 7:00",
        "Colour for Jo: Teal",
        "Colour for Robin: sparkly",
      ].join("\n"),
    );
    expect(settings).toMatchObject({ eveningCheck: "17:30", bedtime: "09:15", staleDays: 3, dimFrom: "22:00", dimUntil: "07:00" });
    expect(settings.colours).toEqual({ jo: "teal" });
  });

  it("ignores impossible values", () => {
    resetSettingsWarnings();
    const settings = parseBoardSettings("Evening check: 25:00\nNeeds sorting is stale after: 0 days");
    expect(settings.eveningCheck).toBe("18:00");
    expect(settings.staleDays).toBe(2);
  });

  it("never logs the Doc's text", () => {
    resetSettingsWarnings();
    const log = memoryLogger();
    parseBoardSettings("Jo's PIN is 1234", log);
    expect(JSON.stringify(log.lines)).not.toContain("1234");
  });

  it("gives a person a stable colour, unless the Doc names one", () => {
    expect(colourFor("Jo", DEFAULT_SETTINGS)).toBe(colourFor("jo", DEFAULT_SETTINGS));
    expect(colourFor("Jo", { ...DEFAULT_SETTINGS, colours: { jo: "purple" } })).toBe("purple");
    expect(colourFor(null, DEFAULT_SETTINGS)).toBe("grey");
  });

  it("dims across midnight", () => {
    const s = { ...DEFAULT_SETTINGS, dimFrom: "21:30", dimUntil: "06:30" };
    expect(isDim("21:29", s)).toBe(false);
    expect(isDim("21:30", s)).toBe(true);
    expect(isDim("02:00", s)).toBe(true);
    expect(isDim("06:30", s)).toBe(false);
    expect(isDim("13:00", { ...s, dimFrom: "12:00", dimUntil: "14:00" })).toBe(true);
  });
});

// ---------------------------------------------------------------- attention strip

let n = 0;
function t(o: Partial<StoredTask> = {}): StoredTask {
  n++;
  return {
    id: `t${n}`, title: `Task ${n}`, dueDate: null, project: "Kids", about: null, assignee: "Alex", notes: "",
    completed: false, proposed: false, createdByService: true, forEventId: null, createdAt: null, ...o,
  };
}
function e(o: Partial<StoredEvent> = {}): StoredEvent {
  n++;
  return {
    id: `e${n}`, title: `Event ${n}`, date: "2026-11-24", startTime: null, endTime: null, location: null, about: null,
    details: "", proposed: false, createdByService: true, createdAt: null, ...o,
  };
}
const at = (iso: string) => new Date(iso);
const attention = (tasks: StoredTask[], events: StoredEvent[], now: Date, settings: BoardSettings = DEFAULT_SETTINGS) =>
  buildAttention(buildBoardData(tasks, events, now, TZ), now, TZ, settings);

describe("attention strip", () => {
  it("is empty when nothing needs attention", () => {
    expect(attention([t({ dueDate: "2026-11-30" })], [], MONDAY)).toEqual([]);
  });

  it("shows overdue tasks in red, linked to the row", () => {
    const items = attention([t({ id: "late", title: "Order dog food", dueDate: "2026-11-21", project: "Home" })], [], MONDAY);
    expect(items).toEqual([{ level: "red", text: "Overdue: Order dog food", href: "/board/tasks#task-late", who: "Alex" }]);
  });

  it("shows tomorrow's prep after the evening check, amber then red after bedtime", () => {
    const disco = e({ id: "disco", title: "Disco" });
    const prep = t({ title: "£3 for disco", forEventId: "disco", dueDate: "2026-11-23" });
    const tasks = [prep, t({ title: "Book bag", dueDate: "2026-11-24" })];
    // 17:00: too early.
    expect(attention(tasks, [disco], at("2026-11-23T17:00:00Z")).filter((i) => i.text.startsWith("Tomorrow"))).toEqual([]);
    // 18:30: amber.
    const evening = attention(tasks, [disco], at("2026-11-23T18:30:00Z"));
    expect(evening.filter((i) => i.text.startsWith("Tomorrow")).map((i) => [i.level, i.text])).toEqual([
      ["amber", "Tomorrow: £3 for disco"],
      ["amber", "Tomorrow: Book bag"],
    ]);
    // 21:15: red.
    const late = attention(tasks, [disco], at("2026-11-23T21:15:00Z"));
    expect(late.filter((i) => i.text.startsWith("Tomorrow")).every((i) => i.level === "red")).toBe(true);
  });

  it("follows the evening check and bedtime from the settings", () => {
    const tasks = [t({ title: "Book bag", dueDate: "2026-11-24" })];
    const settings = { ...DEFAULT_SETTINGS, eveningCheck: "16:00", bedtime: "17:00" };
    expect(attention(tasks, [], at("2026-11-23T16:30:00Z"), settings)[0]).toMatchObject({ level: "amber" });
    expect(attention(tasks, [], at("2026-11-23T17:30:00Z"), settings)[0]).toMatchObject({ level: "red" });
  });

  it("flags tasks due today or tomorrow that nobody has taken on, but not shopping or Proposed ones", () => {
    const items = attention(
      [
        t({ title: "Sign the form", dueDate: "2026-11-23", assignee: null }),
        t({ title: "Milk", dueDate: "2026-11-23", assignee: null, project: "Shopping" }),
        t({ title: "Maybe", dueDate: "2026-11-23", assignee: null, proposed: true }),
        t({ title: "Claimed", dueDate: "2026-11-23", assignee: "Sam" }),
      ],
      [],
      MONDAY,
    );
    expect(items.map((i) => i.text)).toEqual(["Nobody's doing: Sign the form"]);
  });

  it("lists each item once, under its most urgent reason, red first", () => {
    const items = attention(
      [
        t({ id: "a", title: "Late and unclaimed", dueDate: "2026-11-20", assignee: null }),
        t({ id: "b", title: "Tomorrow, unclaimed", dueDate: "2026-11-24", assignee: null }),
      ],
      [],
      at("2026-11-23T19:00:00Z"),
    );
    expect(items.map((i) => [i.level, i.text])).toEqual([
      ["red", "Overdue: Late and unclaimed"],
      ["amber", "Tomorrow: Tomorrow, unclaimed"],
    ]);
  });

  it("puts the dot on who it's about, and names whoever else is doing it", () => {
    const items = attention(
      [
        t({ id: "a", title: "Send Jo's costume", dueDate: "2026-11-21", about: "Jo", assignee: "Sam" }),
        t({ id: "b", title: "Buy new phone", dueDate: "2026-11-21", about: null, assignee: "Sam" }),
        t({ id: "c", title: "Alex's appointment", dueDate: "2026-11-21", about: "Alex", assignee: "Alex" }),
        t({ id: "d", title: "Jo's book bag", dueDate: "2026-11-21", about: "Jo", assignee: null }),
      ],
      [],
      MONDAY,
    );
    expect(items.map((i) => [i.text, i.who]).sort()).toEqual([
      ["Overdue, Sam: Send Jo's costume", "Jo"],
      ["Overdue: Alex's appointment", "Alex"],
      ["Overdue: Buy new phone", "Sam"],
      ["Overdue: Jo's book bag", "Jo"],
    ]);
    const evening = attention([t({ title: "Sign the library form", dueDate: "2026-11-24", about: "Jo", assignee: "Sam" })], [], at("2026-11-23T18:30:00Z"));
    expect(evening.map((i) => [i.text, i.who])).toEqual([["Tomorrow, Sam: Sign the library form", "Jo"]]);
  });

  it("adds one line for things to check older than the stale threshold, linking to the Inbox", () => {
    const old = (title: string) => t({ title, proposed: true, createdAt: "2026-11-20T10:00:00Z" });
    const items = attention([old("One"), old("Two"), t({ title: "New", proposed: true, createdAt: "2026-11-23T08:00:00Z" })], [], MONDAY);
    expect(items).toEqual([{ level: "amber", text: "2 things to check", href: "/board#inbox", who: null }]);
    expect(attention([old("One")], [], MONDAY, { ...DEFAULT_SETTINGS, staleDays: 5 })).toEqual([]);
  });

  it("works on London dates across midnight and the clock change", () => {
    // 00:30 London on Monday 30 March 2026 is 23:30 UTC on Sunday: Monday is "today".
    const items = attention([t({ title: "Due Sunday", dueDate: "2026-03-29" })], [], at("2026-03-29T23:30:00Z"));
    expect(items.map((i) => i.text)).toEqual(["Overdue: Due Sunday"]);
  });
});

// ---------------------------------------------------------------- the pages

class FakeStateObject implements VersionedStore<BoardState> {
  value: BoardState = emptyBoardState();
  generation = 1;
  async load() {
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: BoardState, generation: string) {
    if (generation !== String(this.generation)) return null;
    this.value = structuredClone(value);
    this.generation++;
    return String(this.generation);
  }
}

function setup(options: { now?: Date; rulesText?: string } = {}) {
  const clock = { now: options.now ?? MONDAY };
  const now = () => clock.now;
  const key = base32Decode(newSecret())!;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const state = new BoardStateService(new FakeStateObject(), now);
  const rules: RulesSource | undefined = options.rulesText === undefined
    ? undefined
    : { read: async () => ({ text: options.rulesText!, fromFallback: false, fetchedAt: new Date() }) };
  const data = new BoardDataService({ tasks, calendar, timeZone: TZ, log, now, rules });
  const app = createApp({
    board: {
      auth: new BoardAuth({ state, totpKey: key, log, now }),
      data,
      actions: new BoardActions({ tasks, calendar, state, log, now, onChange: () => data.clear() }),
      log,
      timeZone: TZ,
      now,
    },
  });
  const get = (path: string, cookie?: string) =>
    app.request(path, { headers: cookie ? { Cookie: `fb_session=${cookie}` } : {} });
  const form = (path: string, fields: Record<string, string>, cookie: string) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
      body: new URLSearchParams(fields).toString(),
    });
  async function pair() {
    const code = totp(key, clock.now);
    const res = await app.request("/board/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "Kitchen", entered: code.slice(0, 5), key: code[5]! }).toString(),
    });
    return /fb_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  }
  return { app, tasks, calendar, clock, get, form, pair, log };
}

const TAB_PATHS = ["/board", "/board/calendar", "/board/tasks", "/board/shopping"];
const scripts = (html: string) => [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);

describe("board pages", () => {
  it("renders every tab, with the tab bar and the current tab marked", async () => {
    const s = setup();
    const cookie = await s.pair();
    for (const path of TAB_PATHS) {
      const res = await s.get(path, cookie);
      expect(res.status).toBe(200);
      const html = await res.text();
      for (const label of ["Home", "Calendar", "Tasks", "Shopping"]) expect(html).toContain(`>${label}</a>`);
      expect(html).toContain(`href="${path}" aria-current="page"`);
    }
  });

  it("shows a garbled event title and task note repaired, without changing what's stored", async () => {
    const s = setup();
    const cookie = await s.pair();
    const garbled = "1430 Santa\u00e2\u0080\u0099s grotto at Brothers in Arms ";
    s.calendar.addByPerson(event({ title: garbled, date: "2026-11-24", startTime: "14:30" }));
    await s.tasks.add(task({ title: "CafÃ© money", dueDate: "2026-11-23", notes: "Â£5 in an envelope" }), { proposed: false });
    for (const path of ["/board", "/board/calendar"]) {
      const html = await (await s.get(path, cookie)).text();
      expect(html).toContain("Santa’s grotto");
      expect(html).not.toMatch(/[\u0080-\u009f]|â€|Ã©|Â£/);
    }
    const home = await (await s.get("/board", cookie)).text();
    expect(home).toContain("Café money");
    expect(home).toContain("£5 in an envelope");
    expect(s.calendar.events[0]!.title).toBe(garbled);
  });

  it("shows this week, ready for tomorrow, today and the Inbox on Home", async () => {
    const s = setup();
    const cookie = await s.pair();
    await s.calendar.add(event({ title: "Party at Jump Zone", date: "2026-11-28", startTime: "14:00", about: "Jo" }), { proposed: false });
    await s.tasks.add(task({ title: "Book bag", dueDate: "2026-11-24", assignee: "Alex" }), { proposed: false });
    await s.tasks.add(task({ title: "Order dog food", dueDate: "2026-11-21", project: "Home", assignee: "Sam" }), { proposed: false });
    for (const title of ["One", "Two", "Three"]) await s.tasks.add(task({ title }), { proposed: true });
    const html = await (await s.get("/board", cookie)).text();
    expect(html).toContain("Party at Jump Zone");
    expect(html).toContain("Ready for tomorrow · Tue 24");
    expect(html).toContain("Book bag");
    expect(html).toContain("Today and overdue");
    expect(html).toContain("Order dog food");
    expect(html).not.toContain("Needs sorting");
    // The Inbox has something in it, so it comes first, above This week.
    expect(html.indexOf('id="h-inbox"')).toBeLessThan(html.indexOf('id="h-week"'));
    expect(html).toContain('<span class="isum">3 need you</span>');
    expect(html).not.toContain("Show all");
  });

  it("shows event titles in the calendar grid, three per day then +N", async () => {
    const s = setup();
    const cookie = await s.pair();
    for (let i = 1; i <= 5; i++) {
      await s.calendar.add(event({ title: `Busy thing ${i}`, date: "2026-11-25", startTime: `1${i}:00` }), { proposed: false });
    }
    const html = await (await s.get("/board/calendar", cookie)).text();
    const cell = /<a class="cell[^"]*" href="\/board\/calendar\?day=2026-11-25#list"[\s\S]*?<\/a>/.exec(html)![0];
    expect((cell.match(/class="cev"/g) ?? []).length).toBe(3);
    expect(cell).toContain("+2");
    expect(cell).toContain("11:00 Busy thing 1");
    // The grid runs four weeks from this week's Monday.
    expect(html).toContain("?day=2026-11-23#list");
    expect(html).toContain("?day=2026-12-20#list");
    expect(html).not.toContain("?day=2026-12-21#list");
  });

  it("flips through four weeks at a time, and keeps the page of the day tapped (#207)", async () => {
    const s = setup();
    const cookie = await s.pair();
    await s.calendar.add(event({ title: "January thing", date: "2027-01-05" }), { proposed: false });
    const first = await (await s.get("/board/calendar", cookie)).text();
    expect(first).toContain("Next four weeks");
    expect(first).not.toContain("Previous 4 weeks");
    expect(first).toContain('href="/board/calendar?day=2026-12-21#grid"');
    expect(first.slice(first.indexOf('id="grid"'), first.indexOf('id="list"'))).not.toContain("January thing");

    const second = await (await s.get("/board/calendar?day=2026-12-21", cookie)).text();
    expect(second).toContain("Mon 21 Dec to Sun 17 Jan");
    expect(second).toContain("?day=2027-01-17#list");
    expect(second).not.toContain("?day=2026-12-20#list");
    expect(second).not.toContain("?day=2027-01-18#list");
    expect(second).toContain("January thing");
    expect(second).toContain("Tuesday 5 Jan");
    // Back to the first page goes to today; on, to the next page.
    expect(second).toContain('href="/board/calendar#grid">‹ Previous 4 weeks');
    expect(second).toContain('href="/board/calendar?day=2027-01-18#grid"');
    // A day tapped mid-page keeps the page.
    expect(await (await s.get("/board/calendar?day=2027-01-05", cookie)).text()).toContain("Mon 21 Dec to Sun 17 Jan");
    expect(await (await s.get("/board/calendar?day=2027-01-20", cookie)).text()).toContain('href="/board/calendar?day=2026-12-21#grid"');

    const last = await (await s.get("/board/calendar?day=2027-05-09", cookie)).text();
    expect(last).toContain("Previous 4 weeks");
    expect(last).not.toContain("Next 4 weeks");
    // Past the last page: back to today's page.
    expect(await (await s.get("/board/calendar?day=2027-05-10", cookie)).text()).toContain("Next four weeks");
  });

  it("has a Go to day button beside the heading that opens a form, all without script (#207)", async () => {
    const s = setup();
    const cookie = await s.pair();
    const html = await (await s.get("/board/calendar?day=2027-02-03", cookie)).text();
    const head = /<div class="calhead">[\s\S]*?<\/details>/.exec(html)![0];
    expect(head).toContain('<h2 id="h-grid">');
    expect(head).toContain('<details class="gotoday"><summary class="btn">Go to day</summary><form class="goto"');
    const form = /<form class="goto"[\s\S]*?<\/form>/.exec(html)![0];
    expect(form).toContain('method="get" action="/board/calendar#list"');
    expect(form).toContain('type="date" name="day" value="2027-02-03" min="2026-11-23" max="2027-05-09" required');
    expect(form).toContain('<button class="btn" type="submit">Go</button>');
  });

  it("shows Back to today only once off the first four weeks", async () => {
    const s = setup();
    const cookie = await s.pair();
    const first = await (await s.get("/board/calendar?day=2026-12-10", cookie)).text();
    expect(first).not.toContain("Back to today");
    const later = await (await s.get("/board/calendar?day=2027-01-05", cookie)).text();
    const head = /<div class="calhead">[\s\S]*?<\/details>/.exec(later)![0];
    expect(head).toContain('<a class="btn" href="/board/calendar#grid">Back to today</a>');
  });

  it("lists events from the day tapped, and ignores a day it doesn't know", async () => {
    const s = setup();
    const cookie = await s.pair();
    await s.calendar.add(event({ title: "Early thing", date: "2026-11-24" }), { proposed: false });
    await s.calendar.add(event({ title: "Later thing", date: "2026-12-02" }), { proposed: false });
    const fromLater = await (await s.get("/board/calendar?day=2026-12-01", cookie)).text();
    const list = fromLater.slice(fromLater.indexOf('id="list"'));
    expect(list).toContain("Later thing");
    expect(list).not.toContain("Early thing");
    const bogus = await (await s.get("/board/calendar?day=<script>", cookie)).text();
    expect(bogus.slice(bogus.indexOf('id="list"'))).toContain("Early thing");
  });

  it("shows needs sorting, then each project, on Tasks", async () => {
    const s = setup();
    const cookie = await s.pair();
    await s.tasks.add(task({ title: "Maybe this", project: "Kids" }), { proposed: true });
    await s.tasks.add(task({ title: "Hay delivery", project: "Home" }), { proposed: false });
    const html = await (await s.get("/board/tasks", cookie)).text();
    expect(html).toContain('id="sorting"');
    expect(html.indexOf("Maybe this")).toBeLessThan(html.indexOf("Hay delivery"));
    for (const p of ["Kids", "Home", "Admin"]) expect(html).toContain(`<h2>${p}</h2>`);
  });

  it("lists the shopping with tick boxes", async () => {
    const s = setup();
    const cookie = await s.pair();
    await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    const html = await (await s.get("/board/shopping", cookie)).text();
    expect(html).toContain("Shopping · 1 to buy");
    expect(html).toContain('aria-label="Done: Milk"');
  });

  it("shows the attention strip only when something needs attention", async () => {
    const s = setup();
    const cookie = await s.pair();
    expect(await (await s.get("/board", cookie)).text()).not.toContain('class="strip"');
    // Past the board's 30-second cache.
    s.clock.now = new Date(s.clock.now.getTime() + 60_000);
    await s.tasks.add(task({ title: "Order dog food", dueDate: "2026-11-20", project: "Home", assignee: "Sam" }), { proposed: false });
    const html = await (await s.get("/board", cookie)).text();
    expect(html).toContain('class="strip"');
    expect(html).toContain("Overdue: Order dog food");
  });

  it("shows a long attention item in full in the HTML, clamped to two lines by the CSS", async () => {
    const s = setup();
    const cookie = await s.pair();
    const title = "Sign and hand in Jo's library & pancake day permission slip before the trip on Friday morning";
    await s.tasks.add(task({ title, dueDate: "2026-11-20", project: "Home", about: "Jo", assignee: "Sam" }), { proposed: false });
    const html = await (await s.get("/board", cookie)).text();
    expect(html).toContain(`<span class="att-text">Overdue, Sam: ${title.replace("&", "&amp;").replace("'", "&#39;")}</span>`);
    expect(BOARD_CSS).toMatch(/\.att-text \{[^}]*-webkit-line-clamp: 2;/);
    expect(BOARD_CSS).not.toMatch(/\.att-text \{[^}]*white-space: nowrap/);
    // All items share one grid cell, so the strip is as tall as the tallest one.
    expect(BOARD_CSS).toMatch(/\.strip \{[^}]*display: grid;/);
    expect(BOARD_CSS).toMatch(/\.att \{[^}]*grid-area: 1 \/ 1;/);
  });

  it("shows who's doing a claimed task on its own line, keeping who it's about, with no script needed", async () => {
    const s = setup();
    const cookie = await s.pair();
    await s.tasks.add(task({ title: "Send costume items", dueDate: "2026-11-30", project: "Kids", about: "Jo", assignee: "Sam" }), { proposed: false });
    const html = await (await s.get("/board/tasks", cookie)).text();
    const li = /<li id="task-[^"]*" class="row">(?:(?!<\/li>).)*Send costume items(?:(?!<\/li>).)*<\/li>/s.exec(html)![0];
    expect(li).toContain("Sam&#39;s doing it");
    expect(li).toMatch(/<span class="who"><span class="dot"[^>]*><\/span>Jo<\/span>/);
  });

  it("uses the night colours all day, and the logo's night touches in the rules Doc's dim window (#160)", async () => {
    const morning = setup({ now: new Date("2026-11-23T10:00:00Z") });
    const day = await (await morning.get("/board", await morning.pair())).text();
    expect(day).toContain('class="board night"');
    expect(day).toContain('data-night="0"');
    const late = setup({ now: new Date("2026-11-23T22:00:00Z") });
    const lateHtml = await (await late.get("/board", await late.pair())).text();
    expect(lateHtml).toContain('class="board night"');
    expect(lateHtml).toContain('data-night="1"');
    const custom = setup({ now: new Date("2026-11-23T22:00:00Z"), rulesText: "Dim from: 23:00\nDim until: 06:00" });
    const customHtml = await (await custom.get("/board", await custom.pair())).text();
    expect(customHtml).toContain('class="board night"');
    expect(customHtml).toContain('data-night="0"');
  });

  it("carries what's needed for the out-of-date warning", async () => {
    const s = setup();
    const html = await (await s.get("/board", await s.pair())).text();
    expect(html).toContain('id="fb-updated" class="updated" data-time="09:00"');
    expect(html).toContain("Updated 09:00");
    // Without script, a meta refresh still keeps it fresh.
    expect(html).toContain('<noscript><meta http-equiv="refresh" content="60"');
  });

  it("answers /board/ping for a paired screen only", async () => {
    const s = setup();
    const cookie = await s.pair();
    expect((await s.get("/board/ping", cookie)).status).toBe(204);
    expect((await s.get("/board/ping")).status).toBe(302);
  });

  it("sends an action back to the tab it came from, and Home for anything unexpected", async () => {
    const s = setup();
    const cookie = await s.pair();
    const milk = await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    const bread = await s.tasks.add(task({ title: "Bread", project: "Shopping" }), { proposed: false });
    const csrf = csrfTokenFor(cookie);
    const res = await s.form("/board/actions/complete", { kind: "task", id: milk.id, _csrf: csrf, back: "/shopping" }, cookie);
    expect(res.headers.get("location")).toBe(`/board/shopping?msg=done&undo=${milk.id}`);
    const odd = await s.form("/board/actions/complete", { kind: "task", id: bread.id, _csrf: csrf, back: "//evil.example" }, cookie);
    expect(odd.headers.get("location")).toBe(`/board?msg=done&undo=${bread.id}`);
  });

  it("comes back to the same place on the page after a button, ignoring anything that isn't a plain number", async () => {
    const s = setup();
    const cookie = await s.pair();
    const csrf = csrfTokenFor(cookie);
    const milk = await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    const bread = await s.tasks.add(task({ title: "Bread", project: "Shopping" }), { proposed: false });
    const res = await s.form("/board/actions/complete", { kind: "task", id: milk.id, _csrf: csrf, back: "/tasks", y: "1240" }, cookie);
    expect(res.headers.get("location")).toBe(`/board/tasks?msg=done&undo=${milk.id}&y=1240`);
    const odd = await s.form("/board/actions/complete", { kind: "task", id: bread.id, _csrf: csrf, back: "/tasks", y: "12&x=1" }, cookie);
    expect(odd.headers.get("location")).toBe(`/board/tasks?msg=done&undo=${bread.id}`);
  });

  it("shows this screen's name and browser, escaped, and only to a paired screen", async () => {
    const s = setup();
    expect((await s.get("/board/screen")).status).toBe(302);
    const cookie = await s.pair();
    const res = await s.app.request("/board/screen", {
      headers: {
        Cookie: `fb_session=${cookie}`,
        "User-Agent": "Mozilla/5.0 (Linux; Android 8.1.0; Elo; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/61.0.3163.98 Safari/537.36 <b>",
      },
    });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("Android WebView 61 on Android 8.1");
    expect(html).toContain("older than 138");
    expect(html).toContain("&lt;b&gt;");
    expect(html).not.toContain("<b>");
    const board = await (await s.get("/board", cookie)).text();
    expect(board).toContain('href="/board/screen"');
  });

  it("sends buttons in the background, falling back to an ordinary submit", () => {
    expect(BOARD_SCRIPT).toContain('action.indexOf("/board/actions/") === 0');
    expect(BOARD_SCRIPT).toContain("parser.parseFromString(xhr.responseText, \"text/html\")");
    expect(BOARD_SCRIPT).toContain("form.submit();");
    expect(BOARD_SCRIPT).toContain("if (seq !== latest) { return; }");
  });

  it("puts the scroll field in every button form, and the script fills it and scrolls back", async () => {
    const s = setup();
    const cookie = await s.pair();
    await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    const html = await (await s.get("/board/shopping", cookie)).text();
    const actionForms = html.match(/action="\/board\/actions\//g) ?? [];
    expect(actionForms.length).toBeGreaterThan(0);
    expect((html.match(/name="y"/g) ?? []).length).toBe(actionForms.length);
    expect(BOARD_SCRIPT).toContain("scrollBack(parseInt(y[1], 10))");
    expect(BOARD_SCRIPT).toContain("replaceState");
  });
});

describe("button style (#141)", () => {
  it("turns off the browser's tap highlight everywhere and keeps it off", () => {
    expect(BOARD_CSS).toMatch(/\* \{ -webkit-tap-highlight-color: transparent; \}/);
    // Nothing turns it back on for one control.
    expect(BOARD_CSS.match(/-webkit-tap-highlight-color/g)).toHaveLength(1);
  });

  it("gives buttons the tabs' pressed and focus style, and ticked names the selected tab's colours", () => {
    expect(BOARD_CSS).toMatch(/\.btn:active, \.tick:active \{ background: #E6EEE8; \}/);
    expect(BOARD_CSS).toMatch(/\.tab:active \{ background: #E6EEE8; \}/);
    expect(BOARD_CSS).toMatch(/\.btn:focus-visible/);
    expect(BOARD_CSS).toMatch(/\.btn\[aria-pressed="true"\] \{ background: var\(--header-green\);/);
  });

  it("makes a link button the same height as the others, not underlined (#155)", () => {
    expect(BOARD_CSS).toMatch(/a\.btn \{ display: inline-block; line-height: 52px; text-decoration: none;/);
  });

  it("puts a picker on its own line under the row, with room kept for the ✓ (#140)", () => {
    expect(BOARD_CSS).toMatch(/\.row-slide \{[^}]*flex-wrap: wrap;/);
    expect(BOARD_CSS).toMatch(/\.row-slide > \.picker \{[^}]*flex-basis: 100%;/);
    expect(BOARD_CSS).toMatch(/\.btn\.person\[aria-pressed\]::after \{[^}]*visibility: hidden;/);
  });

  it("gives the row's tray its own line and the tappable title the buttons' pressed and focus style (#151)", () => {
    expect(BOARD_CSS).toMatch(/\.row-slide > \.tray \{[^}]*flex-basis: 100%;/);
    expect(BOARD_CSS).toMatch(/\.title\.tap:active, \.title\.tap\[aria-expanded="true"\] \{ background: #E6EEE8; \}/);
    expect(BOARD_CSS).toMatch(/\.title\.tap:focus-visible/);
  });
});

describe("security headers", () => {
  it("forbids framing and caching, and allows only this page's script", async () => {
    const s = setup();
    const cookie = await s.pair();
    const res = await s.get("/board", cookie);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain("frame-ancestors 'none'");
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
    expect(await res.text()).toContain(`<script nonce="${nonce}">`);
    // A fresh nonce every time.
    const again = (await s.get("/board", cookie)).headers.get("content-security-policy")!;
    expect(again).not.toBe(csp);
  });

  it("sends them on the login page too", async () => {
    const s = setup();
    const res = await s.get("/board/login");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});

describe("wall-screen browser rule", () => {
  // The Elo runs the board in Fully Kiosk Browser (Android WebView 138): page
  // scripts may use anything Chrome 138 has, and nothing newer. esbuild would
  // have to rewrite anything newer, so the script must come out unchanged.
  const forFloor = (code: string) => transformSync(code, { loader: "js", target: `chrome${BOARD_CHROME_FLOOR}` }).code;
  const asWritten = (code: string) => transformSync(code, { loader: "js", target: "esnext" }).code;

  it("keeps the board script to what Chrome 138 runs", () => {
    expect(forFloor(BOARD_SCRIPT)).toBe(asWritten(BOARD_SCRIPT));
  });

  it("keeps the header moments' script to what Chrome 138 runs", () => {
    expect(forFloor(MOMENTS_SCRIPT)).toBe(asWritten(MOMENTS_SCRIPT));
    expect(forFloor(MOTION_CHECK_SCRIPT)).toBe(asWritten(MOTION_CHECK_SCRIPT));
  });

  it("keeps the speed check's script to what Chrome 138 runs (#202)", () => {
    expect(forFloor(SPEED_CHECK_SCRIPT)).toBe(asWritten(SPEED_CHECK_SCRIPT));
  });

  it("keeps the screensaver's script to what Chrome 138 runs", () => {
    expect(forFloor(SCREENSAVER_SCRIPT)).toBe(asWritten(SCREENSAVER_SCRIPT));
  });

  it("keeps a PDF's page-turning script to what Chrome 138 runs (#198)", () => {
    expect(forFloor(ATTACHMENT_SCRIPT)).toBe(asWritten(ATTACHMENT_SCRIPT));
  });

  it("keeps the tap feedback on every page to what Chrome 138 runs", () => {
    expect(forFloor(NAV_SCRIPT)).toBe(asWritten(NAV_SCRIPT));
  });

  it("catches something esbuild won't leave alone for Chrome 138", () => {
    // esbuild still rewrites the RegExp v flag and "using" declarations for Chrome 138, so they stand in for "newer".
    for (const newer of ["var r = /[a-z]/v;", "{ using x = { [Symbol.dispose]() {} }; }"]) {
      expect(forFloor(newer), newer).not.toBe(asWritten(newer));
    }
  });

  it("keeps every script on every tab to Chrome 138, and never loads a module", async () => {
    const s = setup();
    const cookie = await s.pair();
    for (const path of TAB_PATHS) {
      const html = await (await s.get(path, cookie)).text();
      expect(html).not.toContain('type="module"');
      const found = scripts(html);
      expect(found.length).toBeGreaterThan(0);
      for (const code of found) expect(forFloor(code), path).toBe(asWritten(code));
    }
  });
});

describe("feeling like an app, not a website", () => {
  it("answers a tap at once and fades between pages, on every tab, with this request's nonce", async () => {
    const s = setup();
    const cookie = await s.pair();
    for (const path of TAB_PATHS) {
      const res = await s.get(path, cookie);
      const html = await res.text();
      const nonce = /script-src 'nonce-([^']+)'/.exec(res.headers.get("content-security-policy") ?? "")![1]!;
      expect(html, path).toContain(`<script nonce="${nonce}">${NAV_SCRIPT}</script></body>`);
      expect(html, path).toContain("@view-transition { navigation: auto; }");
    }
  });

  it("offers a way back up to the four weeks from a day's list (#208)", async () => {
    const s = setup();
    const cookie = await s.pair();
    const html = await (await s.get("/board/calendar?day=2026-11-26", cookie)).text();
    expect(html).toContain('<div class="listhead"><h2 id="h-list">');
    expect(html).toContain('<a class="btn" href="#h-grid">Back to the four weeks</a>');
  });
});

describe("board data for the new tabs", () => {
  it("has six pages of four weeks of calendar from this week's Monday, and projects without the needs-sorting items", () => {
    const data: BoardData = buildBoardData(
      [t({ title: "Kids thing", project: "Kids" }), t({ title: "Proposed thing", project: "Kids", proposed: true }), t({ title: "Milk", project: "Shopping" })],
      [e({ title: "Wednesday", date: "2026-11-25" })],
      new Date("2026-11-26T12:00:00Z"),
      TZ,
    );
    expect(data.calendar).toHaveLength(CALENDAR_PAGE_DAYS * CALENDAR_PAGES);
    expect(data.calendar[0]).toMatchObject({ date: "2026-11-23", dayName: "Monday" });
    expect(data.calendar[27]!.date).toBe("2026-12-20");
    expect(data.calendar.at(-1)!.date).toBe("2027-05-09");
    // Every day shown is within the events read, even when today is a Sunday (#207).
    expect(CALENDAR_DAYS - 1).toBeLessThanOrEqual(EVENTS_AHEAD_DAYS);
    expect(data.calendar[2]!.events.map((x) => x.title)).toEqual(["Wednesday"]);
    expect(data.projects.map((p) => [p.name, p.items.map((i) => i.title)])).toEqual([
      ["Kids", ["Kids thing"]],
      ["Home", []],
      ["Admin", []],
    ]);
  });
});

describe("row label and doer", () => {
  const OPTS: RowOptions = { back: "/board", today: "2026-11-23", settings: DEFAULT_SETTINGS, nightColours: false };
  const item = (about: string | null, assignee: string | null): BoardItem =>
    buildBoardData([t({ id: "r", dueDate: "2026-11-23", about, assignee })], [], MONDAY, TZ).today.tasks[0]!;

  it("labels a row with who it's about", () => {
    expect(rowView(item("Jo", null), OPTS)).toMatchObject({ who: "Jo", doer: null, doerColour: "" });
  });

  it("labels a task about nobody with whoever it's assigned to", () => {
    expect(rowView(item(null, "Sam"), OPTS)).toMatchObject({ who: "Sam", doer: null });
  });

  it("keeps who it's about as the label once someone else is doing it", () => {
    const row = rowView(item("Jo", "Sam"), OPTS);
    expect(row).toMatchObject({ who: "Jo", doer: "Sam" });
    expect(row.colour).toBe(personColour("Jo", DEFAULT_SETTINGS, false));
    expect(row.doerColour).toBe(personColour("Sam", DEFAULT_SETTINGS, false));
  });

  it("has no separate doer when it's about the person doing it", () => {
    expect(rowView(item("Alex", "Alex"), OPTS)).toMatchObject({ who: "Alex", doer: null });
  });
});

describe("who sent it, in the tray (#184)", () => {
  it("goes on the row's view, never on the main line, and not on Shopping", () => {
    const line = "Sent by Alex from ChatGPT, Monday 2026-11-23.";
    const data = buildBoardData(
      [t({ id: "k", title: "PE kit", dueDate: "2026-11-23", notes: `Bring trainers\n${line}` }), t({ id: "m", title: "Milk", project: "Shopping", notes: line })],
      [],
      MONDAY,
      TZ,
    );
    const opts: RowOptions = { back: "", today: "2026-11-23", settings: DEFAULT_SETTINGS, nightColours: false };
    const row = rowView(data.today.tasks[0]!, opts);
    expect(row.source).toBe("From Alex, via ChatGPT");
    expect(row.meta).toBe("due today · Bring trainers");
    expect(rowView(data.shopping[0]!, { ...opts, shopping: true }).source).toBeUndefined();
  });
});

describe("a Shopping row", () => {
  it("is just its title: the description isn't shown on the Shopping list, but is elsewhere", () => {
    const milk = buildBoardData([t({ id: "m", title: "Milk", project: "Shopping", notes: "Voice command via Alexa." })], [], MONDAY, TZ).shopping[0]!;
    const opts: RowOptions = { back: "/board/shopping", today: "2026-11-23", settings: DEFAULT_SETTINGS, nightColours: false };
    expect(rowView(milk, { ...opts, shopping: true }).meta).toBe("");
    expect(rowView(milk, opts).meta).toContain("Voice command via Alexa.");
  });
});

describe("person colours for names with '&' or 'and' in them (#132)", () => {
  const settings: BoardSettings = { ...DEFAULT_SETTINGS, colours: { "grandma & grandpa": "purple", jo: "blue", robin: "orange" } };
  it("keeps the Doc's colour for a whole name that has one", () => {
    expect(personColour("Grandma & Grandpa", settings, false)).toBe(personColour("purple-holder", { ...settings, colours: { "purple-holder": "purple" } }, false));
    expect(aboutColours("Grandma & Grandpa", settings, false)).toEqual([personColour("Grandma & Grandpa", settings, false)]);
  });
  it("otherwise uses each name's colour, and the first one's for the row", () => {
    expect(personColour("Jo, Robin", settings, false)).toBe(personColour("Jo", settings, false));
    expect(aboutColours("Jo & Robin", settings, false)).toEqual([personColour("Jo", settings, false), personColour("Robin", settings, false)]);
  });
});
