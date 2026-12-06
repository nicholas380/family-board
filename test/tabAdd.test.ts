import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth, csrfTokenFor } from "../src/board/auth.js";
import { BoardDataService } from "../src/board/data.js";
import { boardExtras, BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { TAB_ADD_MAX_ITEMS, TAB_ADD_MESSAGES, TabAdds } from "../src/board/tabAdd.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import type { CaptureExtraction } from "../src/domain/types.js";
import { ExtractionError, type ExtractionRequest, type Extractor } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { event, extraction, FakeCalendarStore, FakeTaskStore, task } from "./fakes.js";

const TZ = "Europe/London";
// Tuesday 24 November 2026, 10:00 in London.
const NOW = new Date("2026-11-24T10:00:00Z");
const KEY = base32Decode(newSecret())!;
const WORDS = "swimming Saturday at 10 at the leisure centre";

class MemoryObject<T> implements VersionedStore<T> {
  generation = 1;
  constructor(public value: T) {}
  async load() {
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: T, generation: string) {
    if (generation !== String(this.generation)) return null;
    this.value = structuredClone(value);
    return String(++this.generation);
  }
}

/** Fake Claude: answers from a function of the request. */
class FakeExtractor implements Extractor {
  calls: ExtractionRequest[] = [];
  constructor(public answer: (r: ExtractionRequest) => CaptureExtraction | Error = () => extraction()) {}
  async extract(request: ExtractionRequest) {
    this.calls.push(request);
    const a = this.answer(request);
    if (a instanceof Error) throw a;
    return a;
  }
}

function setup(answer?: ConstructorParameters<typeof FakeExtractor>[0], options: { withTabAdds?: boolean } = {}) {
  const clock = { now: NOW };
  const now = () => clock.now;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const store = new MemoryObject(emptyBoardState());
  const state = new BoardStateService(store as VersionedStore<BoardState>, now);
  const extractor = new FakeExtractor(answer);
  const data = new BoardDataService({ tasks, calendar, timeZone: TZ, log, now, extras: () => boardExtras(state) });
  let changed = 0;
  const tabAdds = new TabAdds({
    extractor, tasks, calendar, state, timeZone: TZ, budgetMs: 20_000, log, now,
    onChange: () => {
      changed++;
      data.clear();
    },
  });
  const app = createApp({
    board: {
      auth: new BoardAuth({ state, totpKey: KEY, log, now }),
      data,
      actions: new BoardActions({ tasks, calendar, state, log, now, onChange: () => data.clear(), timeZone: TZ }),
      log, now, timeZone: TZ, people: ["Sam", "Alex"],
      ...(options.withTabAdds === false ? {} : { tabAdds }),
    },
  });
  async function pair() {
    const c = totp(KEY, clock.now);
    const res = await app.request("/board/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "Kitchen", entered: c.slice(0, 5), key: c[5]! }).toString(),
    });
    return /fb_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  }
  const api = async (action: string, body: unknown, cookie: string) => {
    const res = await app.request(`/board/api/actions/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Cookie: `fb_session=${cookie}`, "X-CSRF-Token": csrfTokenFor(cookie) },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const get = (path: string, cookie: string) => app.request(path, { headers: { Cookie: `fb_session=${cookie}` } });
  const form = (path: string, fields: Record<string, string>, cookie: string) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
      body: new URLSearchParams({ _csrf: csrfTokenFor(cookie), ...fields }).toString(),
    });
  const later = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  return { app, tasks, calendar, state, store, extractor, tabAdds, log, pair, api, get, form, later, changes: () => changed };
}

const swim = () => event({ title: "Swimming", date: "2026-11-28", startTime: "10:00", endTime: null, location: "Leisure centre" });

// ---------------------------------------------------------------- preview

describe("Preview", () => {
  it("asks Claude for events only on the Calendar box, and saves nothing", async () => {
    const s = setup(() => extraction({ events: [swim()] }));
    const r = await s.tabAdds.preview("event", WORDS, "Kitchen");
    expect(r.outcome).toBe("done");
    if (r.outcome !== "done") return;
    expect(r.preview.items).toEqual([{ title: "Swimming", lines: ["Sat 28 Nov, 10:00", "At Leisure centre"] }]);
    expect(r.preview.token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(s.extractor.calls).toHaveLength(1);
    expect(s.extractor.calls[0]).toMatchObject({ text: WORDS, from: "Kitchen", source: "board", only: "event" });
    expect(s.extractor.calls[0]!.candidates).toBeUndefined();
    expect(s.calendar.events).toEqual([]);
    expect(s.tasks.tasks).toEqual([]);
    expect(Object.keys(s.store.value.pendingAdds)).toEqual([r.preview.token]);
  });

  it("keeps only the box's own kind, whatever comes back", async () => {
    const s = setup(() => extraction({ events: [swim()], tasks: [task({ title: "Goggles" })] }));
    const ev = await s.tabAdds.preview("event", WORDS, "Kitchen");
    expect(ev.outcome === "done" && ev.preview.items.map((i) => i.title)).toEqual(["Swimming"]);
    const t = await s.tabAdds.preview("task", WORDS, "Kitchen");
    expect(t.outcome === "done" && t.preview.items.map((i) => i.title)).toEqual(["Goggles"]);
    expect(s.extractor.calls[1]!.only).toBe("task");
  });

  it("says plainly when an event has no usable date, rather than making a task", async () => {
    for (const events of [[], [swim()].map((e) => ({ ...e, date: "2026-02-30" })), [{ ...swim(), date: "2031-01-01" }]]) {
      const s = setup(() => extraction({ events }));
      const r = await s.tabAdds.preview("event", "swimming lessons", "Kitchen");
      expect(r).toEqual({ outcome: "not-understood", reason: TAB_ADD_MESSAGES["no-date"] });
      expect(s.store.value.pendingAdds).toEqual({});
    }
  });

  it("never puts a task in Shopping, and drops a due date that isn't a real day", async () => {
    const s = setup(() => extraction({ tasks: [task({ title: "Buy a present", project: "Shopping", dueDate: "2026-11-31" }), task({ title: "Book the vet", project: "Admin", dueDate: "2026-11-27" })] }));
    const r = await s.tabAdds.preview("task", "buy a present and book the vet by Friday", "Kitchen");
    expect(r.outcome === "done" && r.preview.items).toEqual([
      { title: "Buy a present", lines: ["Home, no due date"] },
      { title: "Book the vet", lines: ["Admin, due Fri 27 Nov"] },
    ]);
  });

  it("shows what Claude guessed", async () => {
    const s = setup(() => extraction({ events: [{ ...swim(), startTime: "18:00", location: null, assumed: "6 read as 6pm" }] }));
    const r = await s.tabAdds.preview("event", "party Saturday at 6", "Kitchen");
    expect(r.outcome === "done" && r.preview.items[0]!.lines).toEqual(["Sat 28 Nov, 18:00", "Guessed: 6 read as 6pm"]);
  });

  it("refuses more than a few items at once", async () => {
    const s = setup(() => extraction({ tasks: Array.from({ length: TAB_ADD_MAX_ITEMS + 1 }, (_, i) => task({ title: `T${i}` })) }));
    expect(await s.tabAdds.preview("task", "lots", "Kitchen")).toEqual({ outcome: "not-understood", reason: TAB_ADD_MESSAGES["too-many-items"] });
  });

  it("says when Claude ran out of time, and logs no words", async () => {
    const s = setup(() => new ExtractionError("timeout"));
    expect(await s.tabAdds.preview("event", WORDS, "Kitchen")).toEqual({ outcome: "failed", reason: TAB_ADD_MESSAGES.timeout });
    expect(JSON.stringify(s.log.lines)).not.toContain("swimming");
  });
});

// ---------------------------------------------------------------- add

describe("Add", () => {
  it("saves the previewed items not Proposed, with Family Board's marker (as Shopping's box does)", async () => {
    const s = setup((r) => (r.only === "event" ? extraction({ events: [swim()] }) : extraction({ tasks: [task({ title: "Book the vet", project: "Admin" })] })));
    const ev = await s.tabAdds.preview("event", WORDS, "Kitchen");
    const t = await s.tabAdds.preview("task", "book the vet", "Kitchen");
    if (ev.outcome !== "done" || t.outcome !== "done") throw new Error("no preview");

    expect(await s.tabAdds.apply(ev.preview.token, "Kitchen")).toEqual({
      outcome: "done",
      added: [{ title: "Swimming", where: "calendar", date: "2026-11-28", check: false }],
    });
    expect(await s.tabAdds.apply(t.preview.token, "Kitchen")).toEqual({
      outcome: "done",
      added: [{ title: "Book the vet", where: "Admin", date: null, check: false }],
    });
    expect(s.calendar.events).toMatchObject([{ title: "Swimming", date: "2026-11-28", startTime: "10:00", location: "Leisure centre", proposed: false, createdByService: true }]);
    expect(s.tasks.tasks).toMatchObject([{ title: "Book the vet", project: "Admin", proposed: false, createdByService: true }]);
    expect(s.changes()).toBe(2);
    expect(JSON.stringify(s.log.lines)).not.toMatch(/swimming|vet/i);
  });

  it("adds an event over several days, says so in the preview, and shows it on each of its days (#228)", async () => {
    const visitors = event({ title: "Visitors", date: "2026-11-27", lastDate: "2026-11-29" });
    const cottage = event({ title: "Cottage", date: "2026-11-28", lastDate: "2026-11-30", startTime: "16:00", endTime: "10:00" });
    const s = setup(() => extraction({ events: [visitors, cottage] }));
    const cookie = await s.pair();
    const r = await s.tabAdds.preview("event", "visitors staying from the 27th until the 29th", "Kitchen");
    if (r.outcome !== "done") throw new Error("no preview");
    expect(r.preview.items).toEqual([
      { title: "Visitors", lines: ["Fri 27 Nov to Sun 29 Nov, all day"] },
      // The end is on the last day, so an end earlier in the day than the start is kept.
      { title: "Cottage", lines: ["Sat 28 Nov, 16:00 to Mon 30 Nov, 10:00"] },
    ]);

    expect((await s.tabAdds.apply(r.preview.token, "Kitchen")).outcome).toBe("done");
    expect(s.calendar.events).toMatchObject([
      { title: "Visitors", date: "2026-11-27", lastDate: "2026-11-29" },
      { title: "Cottage", date: "2026-11-28", lastDate: "2026-11-30", endTime: "10:00" },
    ]);
    const html = await (await s.get("/board/calendar", cookie)).text();
    const list = html.slice(html.indexOf('id="list"'));
    expect(list.match(/<li id="event-e1" class="row allday"/g)).toHaveLength(3);
    expect(list).toContain("All day, until Sun 29");
  });

  it("adds once, however many times Add is pressed", async () => {
    const s = setup(() => extraction({ events: [swim()] }));
    const r = await s.tabAdds.preview("event", WORDS, "Kitchen");
    if (r.outcome !== "done") throw new Error("no preview");
    const [a, b] = await Promise.all([s.tabAdds.apply(r.preview.token, "Kitchen"), s.tabAdds.apply(r.preview.token, "Kitchen")]);
    expect([a.outcome, b.outcome].sort()).toEqual(["done", "too-late"]);
    expect(s.calendar.events).toHaveLength(1);
  });

  it("is too late after 10 minutes, and for a token it never gave", async () => {
    const s = setup(() => extraction({ events: [swim()] }));
    const r = await s.tabAdds.preview("event", WORDS, "Kitchen");
    if (r.outcome !== "done") throw new Error("no preview");
    s.later(10 * 60_000 + 1);
    expect(await s.tabAdds.apply(r.preview.token, "Kitchen")).toEqual({ outcome: "too-late" });
    expect(await s.tabAdds.apply("madeup", "Kitchen")).toEqual({ outcome: "too-late" });
    expect(s.calendar.events).toEqual([]);
  });

  it("says when nothing could be saved", async () => {
    const s = setup(() => extraction({ events: [swim()] }));
    const r = await s.tabAdds.preview("event", WORDS, "Kitchen");
    if (r.outcome !== "done") throw new Error("no preview");
    s.calendar.failWith = new Error("calendar down");
    expect((await s.tabAdds.apply(r.preview.token, "Kitchen")).outcome).toBe("failed");
    expect(s.changes()).toBe(0);
  });
});

// ---------------------------------------------------------------- the board

describe("On the board", () => {
  it("puts the box at the top of Calendar and Tasks, each for its own kind", async () => {
    const s = setup();
    const cookie = await s.pair();
    const cal = await (await s.get("/board/calendar", cookie)).text();
    expect(cal).toContain('action="/board/tab-add"');
    expect(cal).toContain('name="kind" value="event"');
    expect(cal).toContain("Add to the calendar");
    expect(cal.indexOf("/board/tab-add")).toBeLessThan(cal.indexOf("Next four weeks"));
    const tasks = await (await s.get("/board/tasks", cookie)).text();
    expect(tasks).toContain('name="kind" value="task"');
    expect(tasks.indexOf("/board/tab-add")).toBeLessThan(tasks.indexOf(`id="sorting"`));
    // The person filter shares the "+ Add" row (a sibling of its <details>), ahead of "To check".
    expect(tasks).toMatch(/<div class="addrow"><details[\s\S]*<\/details><nav class="whofilter"/);
    expect(tasks.indexOf('class="whofilter"')).toBeLessThan(tasks.indexOf(`id="sorting"`));
    // Closed under "+ Add", as on Home (#152).
    for (const html of [cal, tasks]) {
      expect(html).toMatch(/<details id="fb-add" class="addtoggle"><summary class="btn primary">\+ Add<\/summary>/);
      expect(html.indexOf('action="/board/tab-add"')).toBeLessThan(html.indexOf("</details>"));
    }
    // Not on Home or Shopping.
    expect(await (await s.get("/board", cookie)).text()).not.toContain("/board/tab-add");
    expect(await (await s.get("/board/shopping", cookie)).text()).not.toContain("/board/tab-add");
  });

  it("has no box without Claude", async () => {
    const s = setup(undefined, { withTabAdds: false });
    const cookie = await s.pair();
    expect(await (await s.get("/board/calendar", cookie)).text()).not.toContain("/board/tab-add");
  });

  it("works without JavaScript: preview page, then Add", async () => {
    const s = setup(() => extraction({ events: [swim()] }));
    const cookie = await s.pair();
    const res = await s.form("/board/tab-add", { kind: "event", text: WORDS }, cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Check before adding");
    expect(html).toContain("Swimming");
    expect(html).toContain("Sat 28 Nov, 10:00");
    expect(html).toContain('href="/board/calendar">Cancel');
    expect(s.calendar.events).toEqual([]);
    const token = /name="id" value="([^"]+)"/.exec(html)![1]!;
    const added = await s.form("/board/tab-add/apply", { kind: "event", id: token }, cookie);
    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toBe("/board/calendar?msg=added");
    expect(s.calendar.events).toHaveLength(1);
  });

  it("keeps the words, with the reason, when nothing could be made of them", async () => {
    const s = setup(() => extraction());
    const cookie = await s.pair();
    const html = await (await s.form("/board/tab-add", { kind: "event", text: "swimming lessons" }, cookie)).text();
    expect(html).toContain("couldn&#39;t find a day or date");
    expect(html).toContain(">swimming lessons</textarea>");
  });

  it("answers the island: tab-add-preview, then tab-add-apply", async () => {
    const s = setup(() => extraction({ tasks: [task({ title: "Book the vet", project: "Admin" })] }));
    const cookie = await s.pair();
    const p = await s.api("tab-add-preview", { kind: "task", text: "book the vet" }, cookie);
    expect(p.status).toBe(200);
    expect(p.json).toMatchObject({ ok: true, outcome: "done", tabAdd: { items: [{ title: "Book the vet", lines: ["Admin, no due date"] }] } });
    const a = await s.api("tab-add-apply", { id: p.json.tabAdd.token }, cookie);
    expect(a.json).toEqual({ ok: true, outcome: "done", added: [{ title: "Book the vet", where: "Admin", date: null, check: false }] });
    expect(s.tasks.tasks).toHaveLength(1);
  });

  it("refuses anything else from the island", async () => {
    const s = setup();
    const cookie = await s.pair();
    expect((await s.api("tab-add-preview", { kind: "shopping", text: "milk" }, cookie)).status).toBe(400);
    expect((await s.api("tab-add-preview", { kind: "task", text: "milk", extra: 1 }, cookie)).status).toBe(400);
    expect((await s.api("tab-add-apply", { id: "../x" }, cookie)).status).toBe(400);
    expect(s.extractor.calls).toEqual([]);
  });
});
