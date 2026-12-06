import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { buildIslands } from "../scripts/build-islands.js";
import { createApp } from "../src/app.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth, csrfTokenFor } from "../src/board/auth.js";
import { BoardDataService } from "../src/board/data.js";
import type { IslandsAsset } from "../src/board/islandsAsset.js";
import { BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { islandJson } from "../src/board/view.js";
import { memoryLogger } from "../src/log.js";
import { FakeCalendarStore, FakeTaskStore, event, task } from "./fakes.js";

/**
 * POST /board/api/actions/:action (the islands' JSON actions), serving the
 * islands bundle, and the board pages with islands switched on.
 */

const SECRET = newSecret();
const KEY = base32Decode(SECRET)!;
const START = new Date("2026-11-23T09:00:10Z");
const ISLANDS: IslandsAsset = { file: "islands.0123456789.js", code: "var x=1;" };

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

function setup(options: { islands?: IslandsAsset | null } = {}) {
  const clock = { now: START };
  const now = () => clock.now;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const state = new BoardStateService(new MemoryState(), now);
  // Board state feeds the data as it does in services.ts.
  const extras = async () => {
    const s = await state.read();
    return {
      claims: Object.fromEntries(Object.entries(s.claims).map(([id, c]) => [id, c.name])),
      notes: s.notes,
      deleted: Object.entries(s.recentlyDeleted).map(([id, d]) => ({ id, title: d.title, at: d.at })),
    };
  };
  const data = new BoardDataService({ tasks, calendar, timeZone: "Europe/London", log, now, extras });
  const app = createApp({
    board: {
      auth: new BoardAuth({ state, totpKey: KEY, log, now }),
      data,
      actions: new BoardActions({ tasks, calendar, state, log, now, onChange: () => data.clear() }),
      log,
      now,
      people: ["Sam", "Alex"],
      islands: options.islands === undefined ? ISLANDS : options.islands,
    },
  });

  async function pair() {
    const c = totp(KEY, clock.now);
    const res = await app.request("/board/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "Kitchen", entered: c.slice(0, 5), key: c[5]! }).toString(),
    });
    expect(res.status).toBe(303);
    return /fb_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  }

  /** Calls the JSON API. `csrf: null` leaves the header out. */
  const api = (action: string, body: unknown, cookie?: string, opts: { csrf?: string | null; contentType?: string } = {}) => {
    const headers: Record<string, string> = { "Content-Type": opts.contentType ?? "application/json", Accept: "application/json" };
    if (cookie) headers.Cookie = `fb_session=${cookie}`;
    const csrf = opts.csrf === undefined ? (cookie ? csrfTokenFor(cookie) : undefined) : opts.csrf;
    if (csrf) headers["X-CSRF-Token"] = csrf;
    return app.request(`/board/api/actions/${action}`, {
      method: "POST",
      headers,
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  };
  const get = (path: string, cookie?: string) => app.request(path, { headers: cookie ? { Cookie: `fb_session=${cookie}` } : {} });

  return { app, tasks, calendar, clock, log, pair, api, get };
}

describe("POST /board/api/actions/:action", () => {
  it("needs a paired screen, answering JSON 401 without one", async () => {
    const s = setup();
    const t = await s.tasks.add(task(), { proposed: false });
    const res = await s.api("complete", { kind: "task", id: t.id });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
    expect(s.tasks.tasks[0]!.completed).toBe(false);
  });

  it("needs the CSRF token, and only in the X-CSRF-Token header", async () => {
    const s = setup();
    const cookie = await s.pair();
    const t = await s.tasks.add(task(), { proposed: false });
    expect((await s.api("complete", { kind: "task", id: t.id }, cookie, { csrf: null })).status).toBe(403);
    expect((await s.api("complete", { kind: "task", id: t.id }, cookie, { csrf: "wrong" })).status).toBe(403);
    // A form can't set the header, so a token in a form field isn't enough.
    const form = await s.api(
      "complete",
      new URLSearchParams({ kind: "task", id: t.id, _csrf: csrfTokenFor(cookie) }).toString(),
      cookie,
      { csrf: null, contentType: "application/x-www-form-urlencoded" },
    );
    expect(form.status).toBe(403);
    expect(s.tasks.tasks[0]!.completed).toBe(false);
  });

  it("completes a task and says how to undo it, and undo works", async () => {
    const s = setup();
    const cookie = await s.pair();
    const t = await s.tasks.add(task({ title: "Sign the form" }), { proposed: false });
    const res = await s.api("complete", { kind: "task", id: t.id }, cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: "done", undo: { action: "undo", id: t.id } });
    expect(s.tasks.tasks[0]!.completed).toBe(true);

    const undo = await s.api("undo", { kind: "task", id: t.id }, cookie);
    expect(await undo.json()).toEqual({ ok: true, outcome: "done" });
    expect(s.tasks.tasks[0]!.completed).toBe(false);
  });

  it("refuses undo after 10 minutes", async () => {
    const s = setup();
    const cookie = await s.pair();
    const t = await s.tasks.add(task(), { proposed: false });
    await s.api("complete", { kind: "task", id: t.id }, cookie);
    s.clock.now = new Date(START.getTime() + 10 * 60_000 + 1000);
    const res = await s.api("undo", { kind: "task", id: t.id }, cookie);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, outcome: "too-late" });
  });

  it("rejects bad input", async () => {
    const s = setup();
    const cookie = await s.pair();
    const t = await s.tasks.add(task(), { proposed: false });
    const bad: [string, unknown][] = [
      ["complete", { kind: "project", id: t.id }],
      ["complete", { kind: "task", id: "../t1" }],
      ["complete", { kind: "task" }],
      ["complete", { kind: "task", id: t.id, extra: "x" }],
      ["rename", { kind: "task", id: t.id }],
      ["note", { kind: "task", id: t.id }],
      ["note", { kind: "task", id: t.id, text: "   " }],
      ["note", { kind: "task", id: t.id, text: "x".repeat(501) }],
      ["claim", { kind: "task", id: t.id, name: "Somebody else" }],
      ["add", { title: "" }],
      ["add", { title: "x".repeat(201) }],
      ["add", { title: "Milk", project: "Kids" }],
      ["complete", "{not json"],
    ];
    for (const [action, body] of bad) {
      const res = await s.api(action, body, cookie);
      expect(res.status, `${action} ${JSON.stringify(body)}`).toBe(400);
      expect(await res.json()).toEqual({ ok: false, outcome: "invalid" });
    }
    expect(s.tasks.tasks[0]!.completed).toBe(false);
    expect(s.tasks.comments).toEqual([]);
    expect(s.tasks.tasks).toHaveLength(1);
  });

  it("refuses delete outside Shopping", async () => {
    const s = setup();
    const cookie = await s.pair();
    const t = await s.tasks.add(task({ project: "Kids" }), { proposed: false });
    const res = await s.api("delete", { kind: "task", id: t.id }, cookie);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ ok: false, outcome: "not-allowed" });
    expect(s.tasks.tasks.find((x) => x.id === t.id)).toBeDefined();
    const ev = await s.calendar.add(event(), { proposed: false });
    expect((await s.api("delete", { kind: "event", id: ev.id }, cookie)).status).toBe(403);
  });

  it("deletes a Shopping item with a restore, and restore puts it back", async () => {
    const s = setup();
    const cookie = await s.pair();
    const milk = await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    const res = await s.api("delete", { kind: "task", id: milk.id }, cookie);
    expect(await res.json()).toEqual({ ok: true, outcome: "done", undo: { action: "restore", id: milk.id } });
    expect((await s.tasks.listOpen()).map((x) => x.title)).toEqual([]);
    const back = await s.api("restore", { kind: "task", id: milk.id }, cookie);
    const restored = (await back.json()) as { id: string };
    expect(restored).toEqual({ ok: true, outcome: "done", id: expect.any(String) });
    expect((await s.tasks.listOpen()).map((x) => [x.id, x.title, x.project])).toEqual([[restored.id, "Milk", "Shopping"]]);
  });

  it("adds a Shopping item, tidying its spaces, and returns its ID", async () => {
    const s = setup();
    const cookie = await s.pair();
    const res = await s.api("add", { title: "  Oat   milk " }, cookie);
    const body = (await res.json()) as { ok: boolean; id: string };
    expect(body).toEqual({ ok: true, outcome: "done", id: expect.any(String) });
    const added = s.tasks.tasks.find((x) => x.id === body.id)!;
    expect([added.title, added.project, added.proposed]).toEqual(["Oat milk", "Shopping", false]);
  });

  it("adds a note within the limit, and claims for one of the board's people", async () => {
    const s = setup();
    const cookie = await s.pair();
    const t = await s.tasks.add(task({ title: "Book the dentist", project: "Home" }), { proposed: false });
    const note = await s.api("note", { kind: "task", id: t.id, text: " " + "x".repeat(500) + " " }, cookie);
    expect(await note.json()).toEqual({ ok: true, outcome: "done" });
    expect(s.tasks.comments[0]!.text).toContain("x".repeat(500));
    const claim = await s.api("claim", { kind: "task", id: t.id, name: "Alex" }, cookie);
    expect(await claim.json()).toEqual({ ok: true, outcome: "done" });
    expect(s.tasks.tasks[0]!.assignee).toBe("Alex");
    // Changing it, and letting go of it (#110).
    const moved = await s.api("claim", { kind: "task", id: t.id, name: "Sam" }, cookie);
    expect(await moved.json()).toEqual({ ok: true, outcome: "done" });
    const freed = await s.api("claim", { kind: "task", id: t.id, release: "1" }, cookie);
    expect(await freed.json()).toEqual({ ok: true, outcome: "done" });
    expect(s.tasks.tasks[0]!.assignee).toBeNull();
    expect((await s.api("claim", { kind: "task", id: t.id, release: "1", name: "Sam" }, cookie)).status).toBe(400);
  });

  it("still refuses dismissing a person's task", async () => {
    const s = setup();
    const cookie = await s.pair();
    const mine = s.tasks.addByPerson(task({ title: "Mine" }));
    const res = await s.api("dismiss", { kind: "task", id: mine.id }, cookie);
    expect(await res.json()).toEqual({ ok: false, outcome: "not-allowed" });
    expect(s.tasks.tasks[0]!.completed).toBe(false);
  });
});

describe("serving the islands bundle", () => {
  it("serves the built file without a session, cached for good", async () => {
    const s = setup();
    const res = await s.get(`/board/static/${ISLANDS.file}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(ISLANDS.code);
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("serves nothing else from /board/static", async () => {
    const s = setup();
    for (const path of ["islands.9999999999.js", "islands.json", "..%2Fserver.js"]) {
      expect((await s.get(`/board/static/${path}`)).status).toBe(404);
    }
    const off = setup({ islands: null });
    expect((await off.get(`/board/static/${ISLANDS.file}`)).status).toBe(404);
  });

  it("loads it with the page's nonce, leaving the CSP as it was", async () => {
    const s = setup();
    const cookie = await s.pair();
    const res = await s.get("/board", cookie);
    const csp = res.headers.get("content-security-policy")!;
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)![1]!;
    expect(await res.text()).toContain(`<script src="/board/static/${ISLANDS.file}" nonce="${nonce}"></script>`);
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain(`script-src 'nonce-${nonce}';`);
  });

  it("leaves the script out when the bundle isn't built", async () => {
    const s = setup({ islands: null });
    const cookie = await s.pair();
    const html = await (await s.get("/board", cookie)).text();
    expect(html).not.toContain("/board/static/");
    // No island markup (the page script's own check for mounted islands is fine).
    expect(html).not.toContain('data-island="');
  });
});

describe("island props", () => {
  it("escapes < so the JSON can't end its script tag", () => {
    const json = islandJson({ title: "</script><script>alert(1)</script>", line: "a b" });
    expect(json).not.toContain("<");
    expect(json).not.toContain(" ");
    expect(JSON.parse(json)).toEqual({ title: "</script><script>alert(1)</script>", line: "a b" });
  });
});

describe("board pages with islands", () => {
  /** Takes the island wrappers out, and evens out the per-request nonce and per-screen CSRF token. */
  const plain = (html: string) =>
    html
      .replace(/<div data-island="[a-z]+">/g, "")
      .replace(/<\/div><script type="application\/json">[^<]*<\/script>/g, "")
      .replace(/<script src="\/board\/static\/[^"]+" nonce="[^"]+"><\/script>/g, "")
      .replace(/nonce="[^"]+"/g, 'nonce="N"')
      .replace(/name="_csrf" value="[^"]+"/g, 'name="_csrf" value="T"');

  async function both(path: string, fill: (s: ReturnType<typeof setup>) => Promise<void>) {
    const on = setup();
    const off = setup({ islands: null });
    await fill(on);
    await fill(off);
    const [a, b] = [await on.pair(), await off.pair()];
    return { on: await (await on.get(path, a)).text(), off: await (await off.get(path, b)).text() };
  }

  async function fill(s: ReturnType<typeof setup>) {
    await s.tasks.add(task({ title: "Sign the form", project: "Kids", dueDate: "2026-11-23" }), { proposed: false });
    await s.tasks.add(task({ title: "Book flu jab", project: "Admin", dueDate: "2026-11-23" }), { proposed: true });
    await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    s.tasks.addByPerson(task({ title: "Fix the gate", project: "Home", dueDate: null }));
  }

  for (const path of ["/board", "/board/tasks", "/board/shopping", "/board/calendar"]) {
    it(`keeps today's HTML, forms and all, underneath the islands on ${path}`, async () => {
      const { on, off } = await both(path, fill);
      expect(plain(on)).toBe(plain(off));
    });
  }

  it("wraps the lists and Shopping, with props that match the rows", async () => {
    const { on } = await both("/board/tasks", fill);
    expect(on).toContain('<div data-island="items"><ul class="rows">');
    const props = [...on.matchAll(/<script type="application\/json">([^<]*)<\/script>/g)].map((m) => JSON.parse(m[1]!));
    const rows = props.flatMap((p) => p.rows);
    expect(rows.map((r: { title: string }) => r.title).sort()).toEqual(["Book flu jab", "Fix the gate", "Sign the form"]);
    // The Proposed one is in To check (the inbox island), with Keep and Remove.
    const flu = rows.find((r: { title: string }) => r.title === "Book flu jab");
    expect(flu).toMatchObject({ type: "check-task", kind: "task", keep: true, remove: true });
    expect(flu.anchor).toMatch(/^task-/);
    expect(on).toContain('<div data-island="inbox">');
    expect(props[0].csrf).toMatch(/\S/);

    const shop = (await both("/board/shopping", fill)).on;
    expect(shop).toMatch(/<div data-island="shopping"><h2 id="h-shop">Shopping · 1 to buy<\/h2><form method="post" action="\/board\/shopping\/add"/);
  });

  it("tells the Shopping island what was deleted lately, so Undo survives a refresh", async () => {
    const s = setup();
    const cookie = await s.pair();
    const milk = await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    await s.api("delete", { kind: "task", id: milk.id }, cookie);
    s.clock.now = new Date(START.getTime() + 60_000);
    const html = await (await s.get("/board/shopping", cookie)).text();
    const props = JSON.parse(/<div data-island="shopping">[\s\S]*?<script type="application\/json">([^<]*)<\/script>/.exec(html)![1]!);
    expect(props.deleted).toEqual([{ id: milk.id, title: "Milk", msLeft: 9 * 60_000 }]);
  });

  it("mounts from the real bundle over a real board page, replacing the forms", async () => {
    const built = await buildIslands();
    const s = setup({ islands: { file: built.file, code: built.code } });
    const cookie = await s.pair();
    await fill(s);
    const html = await (await s.get("/board/shopping", cookie)).text();
    const dom = new JSDOM(html.replace(/<script src="[^"]+" nonce="[^"]+"><\/script>/, ""), { runScripts: "outside-only", url: "https://board.example/board/shopping" });
    try {
      dom.window.eval(built.code);
      const doc = dom.window.document;
      expect(doc.querySelector("[data-island=shopping]")!.getAttribute("data-island-mounted")).toBe("1");
      // The island's buttons, not the forms, are there now.
      expect(doc.querySelector('[data-island] form[action^="/board/actions/"]')).toBeNull();
      expect(doc.querySelector('button[aria-label="Delete: Milk"]')).not.toBeNull();
      expect(typeof (dom.window as unknown as { fbIslands: { busy: () => boolean } }).fbIslands.busy()).toBe("boolean");
    } finally {
      dom.window.close();
    }
  }, 60_000);
});

describe("Calendar day bands and all-day events (#172)", () => {
  it("puts each day under its own band, marks all-day rows and bars, and keeps them first", async () => {
    const s = setup({ islands: null });
    const cookie = await s.pair();
    s.calendar.addByPerson(event({ title: "Swimming", date: "2026-11-24", startTime: "08:00" }));
    const holiday = s.calendar.addByPerson(event({ title: "Inset days", date: "2026-11-24", about: "Jo" }));
    s.calendar.events.find((x) => x.id === holiday.id)!.lastDate = "2026-11-26";
    s.calendar.addByPerson(event({ title: "Nativity", date: "2026-11-23", startTime: "14:00" }));
    const html = await (await s.get("/board/calendar", cookie)).text();
    const list = html.slice(html.indexOf('id="list"'));

    expect(list).toContain('<div class="day today"><h3 class="day-head">Today, Monday</h3>');
    expect(list).toContain('<div class="day tomorrow"><h3 class="day-head">Tomorrow, Tuesday</h3>');
    expect(list).toContain('<div class="day"><h3 class="day-head">Wednesday 25</h3>');
    // On every day it covers, tinted and first.
    expect(list.match(new RegExp(`<li id="event-${holiday.id}" class="row allday"`, "g"))).toHaveLength(3);
    expect(list).toContain("All day, until Thu 26");
    expect(list.indexOf("Inset days")).toBeLessThan(list.indexOf("Swimming"));

    const grid = html.slice(html.indexOf('id="h-grid"'), html.indexOf('id="list"'));
    expect(grid.match(/<span class="cev allday"[^>]*>Inset days<\/span>/g)).toHaveLength(3);
    expect(grid).toMatch(/<span class="cev" [^>]*>14:00 Nativity<\/span>/);
  });

  it("shows a timed event over several days with its start on the first day, and as a bar until it ends after", async () => {
    const s = setup({ islands: null });
    const cookie = await s.pair();
    const trip = s.calendar.addByPerson(event({ title: "Horse holiday", date: "2026-11-24", startTime: "17:00", endTime: "18:00" }));
    s.calendar.events.find((x) => x.id === trip.id)!.lastDate = "2026-11-26";
    const html = await (await s.get("/board/calendar", cookie)).text();
    const list = html.slice(html.indexOf('id="list"'));

    expect(list).toContain("17:00, until Thu 26 18:00");
    expect(list.match(/Until Thu 26 18:00/g)).toHaveLength(2);
    expect(list.match(new RegExp(`<li id="event-${trip.id}" class="row allday"`, "g"))).toHaveLength(2);

    const grid = html.slice(html.indexOf('id="h-grid"'), html.indexOf('id="list"'));
    expect(grid).toMatch(/<span class="cev" [^>]*>17:00 Horse holiday<\/span>/);
    expect(grid.match(/<span class="cev allday"[^>]*>Horse holiday<\/span>/g)).toHaveLength(2);
  });
});

describe("Home's This week rows (#156)", () => {
  it("are plain links to the event on Calendar's list", async () => {
    const s = setup({ islands: null });
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(event({ title: "Swimming", date: "2026-11-25", startTime: "17:00" }));
    const html = await (await s.get("/board", cookie)).text();
    const href = `/board/calendar?day=2026-11-25#event-${swim.id}`;
    expect(html).toContain(`<a class="week-row" id="event-${swim.id}" href="${href}">`);
    const calendar = await (await s.get(href.split("#")[0]!, cookie)).text();
    expect(calendar).toContain(`<li id="event-${swim.id}"`);
  });
});

describe("Home's This week: today and tomorrow, then “Later this week”", () => {
  const laterOf = (html: string) => /<details id="fb-later"[\s\S]*?<\/details>/.exec(html)?.[0] ?? "";

  it("shows today and tomorrow as rows, and folds the rest of the week with a count per day", async () => {
    const s = setup({ islands: null });
    const cookie = await s.pair();
    const today = s.calendar.addByPerson(event({ title: "Bin day", date: "2026-11-23" }));
    const tomorrow = s.calendar.addByPerson(event({ title: "PE day", date: "2026-11-24" }));
    const wed = s.calendar.addByPerson(event({ title: "Dentist", date: "2026-11-25", startTime: "10:15" }));
    s.calendar.addByPerson(event({ title: "Plumber", date: "2026-11-26", startTime: "08:00" }));
    s.calendar.addByPerson(event({ title: "Parents' evening", date: "2026-11-26", startTime: "17:40" }));
    s.calendar.addByPerson(event({ title: "Too far", date: "2026-11-30" }));
    const html = await (await s.get("/board", cookie)).text();
    const later = laterOf(html);
    const before = html.slice(html.indexOf('id="h-week"'), html.indexOf('<details id="fb-later"'));
    expect(before).toContain(`id="event-${today.id}"`);
    expect(before).toContain(`id="event-${tomorrow.id}"`);
    expect(later).toMatch(/^<details id="fb-later" class="later">/);
    expect(later).toContain(`id="event-${wed.id}"`);
    expect(later).toContain('<span class="later-day">Wed<span class="later-n">1</span></span>');
    expect(later).toContain('<span class="later-day">Thu<span class="later-n">2</span></span>');
    expect(later).not.toContain("Too far");
    expect(later).not.toContain("Fri");
  });

  it("starts “Later this week” open when today and tomorrow are empty", async () => {
    const s = setup({ islands: null });
    const cookie = await s.pair();
    s.calendar.addByPerson(event({ title: "Dentist", date: "2026-11-25" }));
    const html = await (await s.get("/board", cookie)).text();
    expect(html).toContain("Nothing today or tomorrow.");
    expect(laterOf(html)).toMatch(/^<details id="fb-later" class="later" open="">/);
  });

  it("has no “Later this week” when the rest of the week is empty", async () => {
    const s = setup({ islands: null });
    const cookie = await s.pair();
    const html = await (await s.get("/board", cookie)).text();
    expect(html).toContain("Nothing on this week.");
    expect(html).not.toContain('<details id="fb-later"');
  });
});

describe("Calendar list rows", () => {
  /** The list part of the Calendar tab. */
  const listOf = (html: string) => html.slice(html.indexOf('id="list"'));
  /** The <li> for an item, by its anchor. */
  const rowOf = (html: string, kind: string, id: string) => new RegExp(`<li id="${kind}-${id}"[\\s\\S]*?</li>`).exec(html)?.[0] ?? "";

  it("with JavaScript off: Note behind every event's title, Confirm and × only on Family Board's suggestions", async () => {
    const s = setup({ islands: null });
    const cookie = await s.pair();
    const suggestion = await s.calendar.add(event({ title: "School disco", date: "2026-11-27" }), { proposed: true });
    const confirmed = await s.calendar.add(event({ title: "Swimming", date: "2026-11-27", startTime: "17:00" }), { proposed: false });
    const persons = s.calendar.addByPerson(event({ title: "Nativity (KS1)", date: "2026-11-24", startTime: "14:00" }));
    const list = listOf(await (await s.get("/board/calendar", cookie)).text());

    const disco = rowOf(list, "event", suggestion.id);
    expect(disco).toContain('action="/board/actions/confirm"');
    expect(disco).toContain('action="/board/actions/dismiss"');
    expect(disco).toContain('name="back" value="/calendar"');
    expect(disco).toContain(`href="/board/item?kind=event&amp;id=${suggestion.id}&amp;back=%2Fcalendar&amp;do=note,about,convert"`);
    expect(disco).toContain("All day");

    for (const [r, id] of [[rowOf(list, "event", confirmed.id), confirmed.id], [rowOf(list, "event", persons.id), persons.id]] as const) {
      expect(r).toContain(`href="/board/item?kind=event&amp;id=${id}&amp;back=%2Fcalendar&amp;do=note,about,convert"`);
      expect(r).not.toContain("/board/actions/dismiss");
      expect(r).not.toContain("/board/actions/confirm");
    }
    expect(rowOf(list, "event", persons.id)).toContain("14:00");
  });

  it("never offers × on a person's event, even one marked Proposed, and refuses it if asked directly", async () => {
    const s = setup({ islands: null });
    const cookie = await s.pair();
    const persons = s.calendar.addByPerson(event({ title: "Nativity (KS1)", date: "2026-11-24" }));
    s.calendar.events.find((e) => e.id === persons.id)!.proposed = true;
    const before = structuredClone(s.calendar.events);

    const list = listOf(await (await s.get("/board/calendar", cookie)).text());
    expect(rowOf(list, "event", persons.id)).toContain("Nativity (KS1)");
    expect(rowOf(list, "event", persons.id)).not.toContain("/board/actions/dismiss");
    expect(rowOf(list, "event", persons.id)).not.toContain("/board/actions/confirm");

    const res = await s.api("dismiss", { kind: "event", id: persons.id }, cookie);
    expect(await res.json()).toEqual({ ok: false, outcome: "not-allowed" });
    const form = await s.app.request("/board/actions/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
      body: new URLSearchParams({ kind: "event", id: persons.id, back: "/calendar", _csrf: csrfTokenFor(cookie) }).toString(),
    });
    expect(form.headers.get("location")).toBe("/board/calendar?msg=not-allowed");
    expect(s.calendar.events).toEqual(before);
    expect(s.calendar.removed).toEqual([]);
  });

  it("confirms a suggestion from the Calendar list and comes back to it", async () => {
    const s = setup({ islands: null });
    const cookie = await s.pair();
    const suggestion = await s.calendar.add(event({ title: "School disco", date: "2026-11-27" }), { proposed: true });
    const res = await s.app.request("/board/actions/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
      body: new URLSearchParams({ kind: "event", id: suggestion.id, back: "/calendar", _csrf: csrfTokenFor(cookie) }).toString(),
    });
    expect(res.headers.get("location")).toBe("/board/calendar?msg=done");
    expect(s.calendar.events[0]!.proposed).toBe(false);
    const list = listOf(await (await s.get("/board/calendar", cookie)).text());
    expect(rowOf(list, "event", suggestion.id)).not.toContain("/board/actions/confirm");
  });

  it("wraps the list in the items island, with the same rows", async () => {
    const s = setup();
    const cookie = await s.pair();
    const suggestion = await s.calendar.add(event({ title: "School disco", date: "2026-11-27" }), { proposed: true });
    const persons = s.calendar.addByPerson(event({ title: "Nativity (KS1)", date: "2026-11-24" }));
    const list = listOf(await (await s.get("/board/calendar", cookie)).text());
    const props = [...list.matchAll(/<div data-island="items">[\s\S]*?<script type="application\/json">([^<]*)<\/script>/g)].map((m) => JSON.parse(m[1]!));
    const rows = props.flatMap((p) => p.rows);
    expect(rows.find((r: { id: string }) => r.id === suggestion.id)).toMatchObject({ kind: "event", confirm: true, dismiss: true, note: true });
    expect(rows.find((r: { id: string }) => r.id === persons.id)).toMatchObject({ kind: "event", confirm: false, dismiss: false, note: true });
  });
});

describe("I'll do it in the row", () => {
  it("keeps the claim page link with JavaScript off, and gives the island the same people with their colours", async () => {
    const off = setup({ islands: null });
    const offCookie = await off.pair();
    const t = await off.tasks.add(task({ title: "Book the dentist", project: "Home" }), { proposed: false });
    const html = await (await off.get("/board/tasks", offCookie)).text();
    // Behind the title (#151): a page listing I'll do it, which links to the claim page.
    const tray = `/board/item?kind=task&id=${t.id}&back=%2Ftasks&do=claim,note,move,convert`;
    expect(html).toContain(`<a class="title tap" href="${tray.replace(/&/g, "&amp;")}">Book the dentist</a>`);
    const actions = await (await off.get(tray, offCookie)).text();
    expect(actions).toContain(`href="/board/claim?kind=task&amp;id=${t.id}&amp;back=%2Ftasks"`);
    expect(actions).toContain(`href="/board/note?kind=task&amp;id=${t.id}&amp;back=%2Ftasks"`);
    expect(actions).toContain(`href="/board/move?kind=task&amp;id=${t.id}&amp;back=%2Ftasks"`);
    expect(actions).toContain('href="/board/tasks"');

    const on = setup();
    const cookie = await on.pair();
    await on.tasks.add(task({ title: "Book the dentist", project: "Home" }), { proposed: false });
    const page = await (await on.get("/board/tasks", cookie)).text();
    const props = [...page.matchAll(/<script type="application\/json">([^<]*)<\/script>/g)].map((m) => JSON.parse(m[1]!));
    const withRows = props.find((p) => p.rows.some((r: { title: string }) => r.title === "Book the dentist"));
    expect(withRows.people.map((p: { name: string }) => p.name)).toEqual(["Sam", "Alex"]);
    expect(withRows.people[0].colour).toMatch(/^#[0-9A-Fa-f]{6}$/);
  });
});
