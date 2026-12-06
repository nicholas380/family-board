import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BoardActions, DISMISS_COMMENT } from "../src/board/actions.js";
import { BoardAuth, csrfTokenFor, sha256 } from "../src/board/auth.js";
import { BoardDataService } from "../src/board/data.js";
import { BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, STEP_SECONDS, totp } from "../src/board/totp.js";
import { memoryLogger } from "../src/log.js";
import { event, FakeCalendarStore, FakeTaskStore, task } from "./fakes.js";

const SECRET = newSecret();
const KEY = base32Decode(SECRET)!;
const START = new Date("2026-11-23T08:00:10Z");
const DAY = 86_400_000;

/** The shared GCS object, in memory. Can pretend another instance wrote first. */
class FakeStateObject implements VersionedStore<BoardState> {
  value: BoardState = emptyBoardState();
  generation = 1;
  saves = 0;
  /** Each entry runs once, as "another instance" saving just before our save. */
  interference: ((s: BoardState) => void)[] = [];
  alwaysConflict = false;

  async load() {
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: BoardState, generation: string) {
    const other = this.interference.shift();
    if (other) {
      other(this.value);
      this.generation++;
    }
    if (this.alwaysConflict || generation !== String(this.generation)) return null;
    this.value = structuredClone(value);
    this.generation++;
    this.saves++;
    return String(this.generation);
  }
}

function setup(options: { store?: FakeStateObject; clock?: { now: Date } } = {}) {
  const clock = options.clock ?? { now: START };
  const now = () => clock.now;
  const store = options.store ?? new FakeStateObject();
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const state = new BoardStateService(store, now);
  const data = new BoardDataService({ tasks, calendar, timeZone: "Europe/London", log, now });
  const app = createApp({
    board: {
      auth: new BoardAuth({ state, totpKey: KEY, log, now }),
      data,
      actions: new BoardActions({ tasks, calendar, state, log, now, onChange: () => data.clear() }),
      log,
    },
  });

  const code = (stepsFromNow = 0) => totp(KEY, new Date(clock.now.getTime() + stepsFromNow * STEP_SECONDS * 1000));
  const form = (path: string, fields: Record<string, string>, cookie?: string, headers: Record<string, string> = {}) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: `fb_session=${cookie}` } : {}), ...headers },
      body: new URLSearchParams(fields).toString(),
    });
  const get = (path: string, cookie?: string, headers: Record<string, string> = {}) =>
    app.request(path, { headers: { ...(cookie ? { Cookie: `fb_session=${cookie}` } : {}), ...headers } });

  /** Types a code on the keypad: five digits so far, then the sixth press. */
  const typeCode = (path: string, c: string, extra: Record<string, string> = {}, cookie?: string) =>
    form(path, { entered: c.slice(0, 5), key: c[5]!, ...extra }, cookie);

  const cookieFrom = (res: Response) => /fb_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];

  /** Pairs a screen and returns its session cookie. */
  async function pair(name = "Kitchen") {
    const res = await typeCode("/board/login", code(), { name });
    expect(res.status).toBe(303);
    return cookieFrom(res)!;
  }

  return { app, store, log, tasks, calendar, clock, code, form, get, typeCode, cookieFrom, pair };
}

const later = (clock: { now: Date }, ms: number) => {
  clock.now = new Date(clock.now.getTime() + ms);
};

describe("pairing a screen", () => {
  it("shows a keypad and a name field defaulting to Kitchen", async () => {
    const { get } = setup();
    const html = await (await get("/board/login")).text();
    expect(html).toContain('name="name" value="Kitchen"');
    for (const d of "0123456789") expect(html).toContain(`name="key" value="${d}"`);
    expect(html).not.toContain("<script");
  });

  it("builds the code one key at a time without JavaScript", async () => {
    const { form } = setup();
    const html = await (await form("/board/login", { name: "Hall", entered: "12", key: "3" })).text();
    expect(html).toContain('name="entered" value="123"');
    expect(html).toContain('value="Hall"');
    const back = await (await form("/board/login", { name: "Hall", entered: "123", key: "back" })).text();
    expect(back).toContain('name="entered" value="12"');
  });

  it("pairs on a good code and sets the session cookie with the right flags", async () => {
    const { typeCode, code, store, log } = setup();
    const res = await typeCode("/board/login", code(), { name: "Kitchen" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/board");
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^fb_session=[A-Za-z0-9_-]{43};/);
    expect(cookie).toContain("Max-Age=34560000");
    expect(cookie).toContain("Path=/board");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");

    // Only the hash of the session ID is stored.
    const id = /fb_session=([^;]+)/.exec(cookie)![1]!;
    expect(Object.keys(store.value.sessions)).toEqual([sha256(id)]);
    expect(JSON.stringify(store.value)).not.toContain(id);
    expect(store.value.sessions[sha256(id)]).toMatchObject({ name: "Kitchen", createdAt: START.toISOString() });
    expect(log.lines).toContainEqual({ severity: "INFO", message: "board.login_ok", fields: { screen: "Kitchen" } });
    expect(log.lines).toContainEqual({ severity: "ERROR", message: "board.screen_paired", fields: { screen: "Kitchen", newName: true } });
  });

  it("accepts the previous and next code too, but not further out", async () => {
    const { typeCode, code } = setup();
    expect((await typeCode("/board/login", code(-1))).status).toBe(303);
    const s2 = setup();
    expect((await s2.typeCode("/board/login", s2.code(1))).status).toBe(303);
    const s3 = setup();
    expect((await s3.typeCode("/board/login", s3.code(-2))).status).toBe(401);
  });

  it("refuses a wrong code, logging only the running count", async () => {
    const { typeCode, log } = setup();
    const res = await typeCode("/board/login", "000000");
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("That code didn&#39;t work");
    expect(log.lines).toEqual([{ severity: "WARNING", message: "board.login_failed", fields: { count: 1 } }]);
  });

  it("lets each code work only once, and refuses earlier ones", async () => {
    const { typeCode, code, clock } = setup();
    const first = code();
    expect((await typeCode("/board/login", first)).status).toBe(303);
    expect((await typeCode("/board/login", first)).status).toBe(401);
    // The previous step's code is still inside the window, but it's older than the one used.
    expect((await typeCode("/board/login", code(-1))).status).toBe(401);
    later(clock, STEP_SECONDS * 1000);
    expect((await typeCode("/board/login", code())).status).toBe(303);
  });
});

describe("lockout", () => {
  it("refuses every login for 15 minutes after 5 wrong codes, then lets a good code in", async () => {
    const { typeCode, code, clock, log } = setup();
    for (let i = 1; i <= 4; i++) expect((await typeCode("/board/login", "000000")).status).toBe(401);
    const fifth = await typeCode("/board/login", "000000");
    expect(fifth.status).toBe(429);
    expect(await fifth.text()).toContain("Too many tries, wait 15 minutes");

    // Even a correct code is refused, with the same page.
    const locked = await typeCode("/board/login", code());
    expect(locked.status).toBe(429);
    expect(await locked.text()).toContain("Too many tries, wait 15 minutes");

    later(clock, 14 * 60_000);
    expect((await typeCode("/board/login", code())).status).toBe(429);
    later(clock, 61_000);
    expect((await typeCode("/board/login", code())).status).toBe(303);

    expect(log.lines.filter((l) => l.message === "board.login_failed").map((l) => l.fields?.count)).toEqual([1, 2, 3, 4]);
    expect(log.lines.some((l) => l.message === "board.locked")).toBe(true);
  });

  it("makes each lockout longer (15 min, 30, 1 hour, then 2 hours), and says how long", async () => {
    const { typeCode, code, clock, log } = setup();
    const lockOut = async () => {
      for (let i = 1; i <= 4; i++) await typeCode("/board/login", "000000");
      return typeCode("/board/login", "000000");
    };
    const waits: string[] = [];
    for (const minutes of [15, 30, 60, 120, 120]) {
      const res = await lockOut();
      expect(res.status).toBe(429);
      waits.push(await res.text());
      later(clock, minutes * 60_000 - 1000);
      expect((await typeCode("/board/login", code())).status).toBe(429);
      later(clock, 2000);
    }
    expect(waits[0]).toContain("wait 15 minutes");
    expect(waits[1]).toContain("wait 30 minutes");
    expect(waits[2]).toContain("wait about 1 hour");
    expect(waits[3]).toContain("wait about 2 hours");
    expect(waits[4]).toContain("wait about 2 hours");
    expect(log.lines.filter((l) => l.message === "board.locked").map((l) => l.fields?.waitMinutes)).toEqual([15, 30, 60, 120, 120]);
  });

  it("starts again at 15 minutes after a good code", async () => {
    const { typeCode, code, clock } = setup();
    for (let i = 1; i <= 5; i++) await typeCode("/board/login", "000000");
    later(clock, 16 * 60_000);
    expect((await typeCode("/board/login", code())).status).toBe(303);
    for (let i = 1; i <= 4; i++) await typeCode("/board/login", "000000");
    expect(await (await typeCode("/board/login", "000000")).text()).toContain("wait 15 minutes");
  });

  it("starts again at 15 minutes after a quiet day", async () => {
    const { typeCode, clock } = setup();
    for (let i = 1; i <= 5; i++) await typeCode("/board/login", "000000");
    later(clock, 16 * 60_000);
    for (let i = 1; i <= 5; i++) await typeCode("/board/login", "000000"); // second lockout: 30 minutes
    later(clock, 31 * 60_000 + 24 * 3_600_000);
    for (let i = 1; i <= 4; i++) await typeCode("/board/login", "000000");
    expect(await (await typeCode("/board/login", "000000")).text()).toContain("wait 15 minutes");
  });

  it("raises an ERROR when a lockout begins, but only a warning for refused tries during it", async () => {
    const { typeCode, code, log } = setup();
    for (let i = 1; i <= 5; i++) await typeCode("/board/login", "000000");
    await typeCode("/board/login", code());
    await typeCode("/board/login", "000000");
    expect(log.lines.filter((l) => l.severity === "ERROR" && l.message === "board.locked")).toHaveLength(1);
    expect(log.lines.filter((l) => l.message === "board.locked_refused")).toHaveLength(2);
  });

  it("counts wrong codes across the whole service, not per instance", async () => {
    const store = new FakeStateObject();
    const clock = { now: START };
    const a = setup({ store, clock });
    const b = setup({ store, clock });
    for (let i = 0; i < 2; i++) await a.typeCode("/board/login", "000000");
    for (let i = 0; i < 2; i++) await b.typeCode("/board/login", "000000");
    expect((await a.typeCode("/board/login", "000000")).status).toBe(429);
    expect((await b.typeCode("/board/login", b.code())).status).toBe(429);
  });

  it("forgets old failures after 15 minutes", async () => {
    const { typeCode, code, clock } = setup();
    for (let i = 0; i < 4; i++) await typeCode("/board/login", "000000");
    later(clock, 16 * 60_000);
    expect((await typeCode("/board/login", "000000")).status).toBe(401);
    expect((await typeCode("/board/login", code())).status).toBe(303);
  });
});

describe("state written by two instances", () => {
  it("re-applies a change when another instance saved first", async () => {
    const { typeCode, code, store } = setup();
    // Another screen pairs in between our read and our write.
    store.interference.push((s) => {
      s.sessions.other = { name: "Hall", createdAt: START.toISOString(), lastSeenAt: START.toISOString(), expiresAt: new Date(START.getTime() + 400 * DAY).toISOString() };
    });
    expect((await typeCode("/board/login", code(), { name: "Kitchen" })).status).toBe(303);
    expect(Object.values(store.value.sessions).map((s) => s.name).sort()).toEqual(["Hall", "Kitchen"]);
  });

  it("lets the same code in only once, even if two instances check it at the same moment", async () => {
    const { typeCode, code, store } = setup();
    const c = code();
    const step = Math.floor(START.getTime() / 1000 / STEP_SECONDS);
    // The other instance accepts this code just before our save.
    store.interference.push((s) => {
      s.lastUsedStep = step;
    });
    expect((await typeCode("/board/login", c)).status).toBe(401);
    expect(Object.keys(store.value.sessions)).toHaveLength(0);
  });

  it("shows a busy page if the state keeps changing", async () => {
    const { typeCode, code, store } = setup();
    store.alwaysConflict = true;
    const res = await typeCode("/board/login", code());
    expect(res.status).toBe(503);
    expect(await res.text()).toContain("busy");
  });
});

describe("sessions", () => {
  it("sends unpaired visitors to /board/login, and answers 401 to JSON", async () => {
    const { get, form } = setup();
    for (const path of ["/board", "/board/admin"]) {
      const res = await get(path);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/board/login");
    }
    const data = await get("/board/data");
    expect(data.status).toBe(401);
    expect(await data.json()).toEqual({ error: "Unauthorized" });
    expect((await get("/board", "x".repeat(43))).status).toBe(302);
    expect((await form("/board/actions/complete", { kind: "task", id: "t1" }, undefined, { Accept: "application/json" })).status).toBe(401);
  });

  it("lets a paired screen in", async () => {
    const { pair, get } = setup();
    const cookie = await pair();
    const res = await get("/board", cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    for (const heading of ["This week", "Ready for tomorrow", "Today and overdue", "Inbox", "Shopping"]) expect(html).toContain(heading);
    expect(html).toContain('<meta http-equiv="refresh" content="60"');
    expect((await get("/board/data", cookie)).status).toBe(200);
  });

  it("updates last seen at most once an hour", async () => {
    const { pair, get, store, clock } = setup();
    const cookie = await pair();
    const saves = store.saves;
    later(clock, 30 * 60_000);
    await get("/board", cookie);
    expect(store.saves).toBe(saves);
    later(clock, 31 * 60_000);
    await get("/board", cookie);
    expect(store.saves).toBe(saves + 1);
    expect(Object.values(store.value.sessions)[0]!.lastSeenAt).toBe(clock.now.toISOString());
  });

  it("renews the cookie once it has under 300 days left, so a screen in use never logs out", async () => {
    const { pair, get, clock, store, cookieFrom } = setup();
    const cookie = await pair();
    later(clock, 99 * DAY);
    const early = await get("/board", cookie);
    expect(early.headers.get("set-cookie")).toBeNull();

    later(clock, 2 * DAY); // 101 days in: 299 left
    const renewed = await get("/board", cookie);
    expect(cookieFrom(renewed)).toBe(cookie);
    expect(renewed.headers.get("set-cookie")).toContain("Max-Age=34560000");
    expect(Object.values(store.value.sessions)[0]!.expiresAt).toBe(new Date(clock.now.getTime() + 400 * DAY).toISOString());

    later(clock, 399 * DAY);
    expect((await get("/board", cookie)).status).toBe(200);
  });

  it("expires a session that wasn't used for 400 days", async () => {
    const { pair, get, clock } = setup();
    const cookie = await pair();
    later(clock, 401 * DAY);
    expect((await get("/board", cookie)).status).toBe(302);
  });
});

describe("CSRF", () => {
  it("refuses a POST without the token, with the wrong token, or with another screen's token", async () => {
    const s = setup();
    const kitchen = await s.pair("Kitchen");
    later(s.clock, STEP_SECONDS * 1000);
    const hall = await s.pair("Hall");
    const t = await s.tasks.add(task({ title: "Milk" }), { proposed: false });

    const post = (token: string | null) =>
      s.form("/board/actions/complete", { kind: "task", id: t.id, ...(token === null ? {} : { _csrf: token }) }, kitchen);
    expect((await post(null)).status).toBe(403);
    expect((await post("wrong")).status).toBe(403);
    expect((await post(csrfTokenFor(hall))).status).toBe(403);
    expect(s.tasks.tasks[0]!.completed).toBe(false);

    const ok = await post(csrfTokenFor(kitchen));
    expect(ok.status).toBe(303);
    expect(s.tasks.tasks[0]!.completed).toBe(true);
  });

  it("accepts the token in a header for scripts", async () => {
    const s = setup();
    const cookie = await s.pair();
    const t = await s.tasks.add(task(), { proposed: false });
    const res = await s.app.request("/board/actions/complete", {
      method: "POST",
      headers: { Cookie: `fb_session=${cookie}`, "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrfTokenFor(cookie) },
      body: JSON.stringify({ kind: "task", id: t.id }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "done" });
  });

  it("puts the token in every form on the board", async () => {
    const s = setup();
    const cookie = await s.pair();
    await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: true });
    const html = await (await s.get("/board", cookie)).text();
    const forms = html.match(/<form method="post"/g) ?? [];
    const tokens = html.match(new RegExp(`name="_csrf" value="${csrfTokenFor(cookie)}"`, "g")) ?? [];
    expect(forms.length).toBeGreaterThan(0);
    expect(tokens.length).toBe(forms.length);
  });
});

describe("admin", () => {
  it("asks for a fresh code every time, then lists screens; revoking signs a screen out at once", async () => {
    const s = setup();
    const kitchen = await s.pair("Kitchen");
    later(s.clock, STEP_SECONDS * 1000);
    const hall = await s.pair("Hall");
    later(s.clock, STEP_SECONDS * 1000);

    const page = await (await s.get("/board/admin", kitchen)).text();
    expect(page).toContain("fresh code");
    expect(page).not.toContain("Revoke");

    const list = await s.typeCode("/board/admin", s.code(), { _csrf: csrfTokenFor(kitchen) }, kitchen);
    expect(list.status).toBe(200);
    const html = await list.text();
    expect(html).toContain("Kitchen");
    expect(html).toContain("Hall");
    expect(html).toContain("this screen");
    const grant = /name="grant" value="([^"]+)"/.exec(html)![1]!;

    // Visiting again needs a code again.
    expect(await (await s.get("/board/admin", kitchen)).text()).not.toContain("Revoke");

    const revoke = await s.form("/board/admin/revoke", { _csrf: csrfTokenFor(kitchen), grant, target: sha256(hall) }, kitchen);
    expect(revoke.status).toBe(200);
    expect(await revoke.text()).toContain("Revoked");
    expect((await s.get("/board", hall)).status).toBe(302);
    expect((await s.get("/board", kitchen)).status).toBe(200);
    expect(s.log.lines).toContainEqual({ severity: "INFO", message: "board.revoked", fields: { screen: "Hall", by: "Kitchen" } });
  });

  it("refuses to revoke without a valid grant, or once it's over 5 minutes old", async () => {
    const s = setup();
    const kitchen = await s.pair("Kitchen");
    later(s.clock, STEP_SECONDS * 1000);
    const hall = await s.pair("Hall");
    later(s.clock, STEP_SECONDS * 1000);
    const csrf = csrfTokenFor(kitchen);

    expect((await s.form("/board/admin/revoke", { _csrf: csrf, grant: "made-up", target: sha256(hall) }, kitchen)).status).toBe(403);

    const html = await (await s.typeCode("/board/admin", s.code(), { _csrf: csrf }, kitchen)).text();
    const grant = /name="grant" value="([^"]+)"/.exec(html)![1]!;
    // Another screen can't use this screen's grant.
    expect((await s.form("/board/admin/revoke", { _csrf: csrfTokenFor(hall), grant, target: sha256(kitchen) }, hall)).status).toBe(403);

    later(s.clock, 5 * 60_000 + 1000);
    expect((await s.form("/board/admin/revoke", { _csrf: csrf, grant, target: sha256(hall) }, kitchen)).status).toBe(403);
    expect((await s.get("/board", hall)).status).toBe(200);
  });

  it("uses the same single-use codes and lockout as pairing", async () => {
    const s = setup();
    const cookie = await s.pair();
    const csrf = csrfTokenFor(cookie);
    // The code used to pair can't open admin.
    expect((await s.typeCode("/board/admin", s.code(), { _csrf: csrf }, cookie)).status).toBe(401);
    for (let i = 0; i < 3; i++) await s.typeCode("/board/admin", "000000", { _csrf: csrf }, cookie);
    expect((await s.typeCode("/board/admin", "000000", { _csrf: csrf }, cookie)).status).toBe(429);
  });

  it("needs the CSRF token to submit the code", async () => {
    const s = setup();
    const cookie = await s.pair();
    later(s.clock, STEP_SECONDS * 1000);
    expect((await s.typeCode("/board/admin", s.code(), {}, cookie)).status).toBe(403);
  });
});

describe("actions", () => {
  async function withScreen() {
    const s = setup();
    const cookie = await s.pair();
    const act = (action: string, kind: string, id: string) =>
      s.form(`/board/actions/${action}`, { kind, id, _csrf: csrfTokenFor(cookie) }, cookie);
    return { ...s, cookie, act };
  }

  it("completes any open task, people's own too, and offers undo for 10 minutes", async () => {
    const s = await withScreen();
    const mine = s.tasks.addByPerson(task({ title: "Call the dentist", project: "Admin" }));
    const res = await s.act("complete", "task", mine.id);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`/board?msg=done&undo=${mine.id}`);
    expect(s.tasks.tasks[0]!.completed).toBe(true);
    expect(await (await s.get(res.headers.get("location")!, s.cookie)).text()).toContain("Undo");

    later(s.clock, 9 * 60_000);
    expect((await s.act("undo", "task", mine.id)).headers.get("location")).toBe("/board?msg=done");
    expect(s.tasks.tasks[0]!.completed).toBe(false);
  });

  it("refuses undo after 10 minutes, or for a task not ticked off on the board", async () => {
    const s = await withScreen();
    const t = await s.tasks.add(task(), { proposed: false });
    await s.act("complete", "task", t.id);
    later(s.clock, 10 * 60_000 + 1000);
    expect((await s.act("undo", "task", t.id)).headers.get("location")).toBe("/board?msg=too-late");
    expect(s.tasks.tasks[0]!.completed).toBe(true);

    const other = await s.tasks.add(task({ title: "Other" }), { proposed: false });
    await s.tasks.complete(other.id);
    expect((await s.act("undo", "task", other.id)).headers.get("location")).toBe("/board?msg=too-late");
  });

  it("confirms a Proposed task and a Family Board event", async () => {
    const s = await withScreen();
    const t = await s.tasks.add(task(), { proposed: true });
    const e = await s.calendar.add(event(), { proposed: true });
    await s.act("confirm", "task", t.id);
    await s.act("confirm", "event", e.id);
    expect(s.tasks.tasks[0]!.proposed).toBe(false);
    expect(s.calendar.events[0]).toMatchObject({ proposed: false, title: e.title, date: e.date });
  });

  it("dismisses Family Board items: a task is completed with a comment, an event deleted", async () => {
    const s = await withScreen();
    const t = await s.tasks.add(task(), { proposed: true });
    const e = await s.calendar.add(event(), { proposed: true });
    await s.act("dismiss", "task", t.id);
    await s.act("dismiss", "event", e.id);
    expect(s.tasks.tasks[0]!.completed).toBe(true);
    expect(s.tasks.comments).toEqual([{ id: t.id, text: DISMISS_COMMENT }]);
    expect(s.calendar.removed).toEqual([e.id]);
  });

  it("refuses to dismiss anything a person created", async () => {
    const s = await withScreen();
    const t = s.tasks.addByPerson(task({ title: "Granny's present" }));
    const e = s.calendar.addByPerson(event({ title: "Granny's birthday" }));
    const r1 = await s.act("dismiss", "task", t.id);
    const r2 = await s.act("dismiss", "event", e.id);
    expect(r1.headers.get("location")).toBe("/board?msg=not-allowed");
    expect(r2.headers.get("location")).toBe("/board?msg=not-allowed");
    expect(s.tasks.tasks[0]!.completed).toBe(false);
    expect(s.tasks.comments).toEqual([]);
    expect(s.calendar.events).toHaveLength(1);
    expect(s.calendar.removed).toEqual([]);
    expect(s.log.lines.filter((l) => l.message === "board.action").map((l) => l.fields?.outcome)).toEqual(["not-allowed", "not-allowed"]);
  });

  it("refuses to confirm a person's event", async () => {
    const s = await withScreen();
    const e = s.calendar.addByPerson(event());
    expect((await s.act("confirm", "event", e.id)).headers.get("location")).toBe("/board?msg=not-allowed");
  });

  it("works by real ID from the store, ignoring anything else sent", async () => {
    const s = await withScreen();
    const t = s.tasks.addByPerson(task({ title: "Person's task" }));
    // Claiming it's ours, or sending a title, changes nothing.
    const res = await s.form(
      "/board/actions/dismiss",
      { kind: "task", id: t.id, createdByService: "true", title: "Something else", _csrf: csrfTokenFor(s.cookie) },
      s.cookie,
    );
    expect(res.headers.get("location")).toBe("/board?msg=not-allowed");
    expect((await s.act("complete", "task", "no-such-task")).headers.get("location")).toBe("/board?msg=not-found");
    expect((await s.act("complete", "event", "e1")).headers.get("location")).toBe("/board?msg=not-allowed");
    expect((await s.act("explode", "task", t.id)).status).toBe(400);
  });

  it("won't complete a task outside the family's projects", async () => {
    const s = await withScreen();
    const t = s.tasks.addByPerson(task({ project: "Work" }));
    expect((await s.act("complete", "task", t.id)).headers.get("location")).toBe("/board?msg=not-allowed");
  });

  it("clears the board cache after an action", async () => {
    const s = await withScreen();
    const t = await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    const before = (await (await s.get("/board/data", s.cookie)).json()) as { shopping: unknown[] };
    expect(before.shopping).toHaveLength(1);
    await s.act("complete", "task", t.id);
    const after = (await (await s.get("/board/data", s.cookie)).json()) as { shopping: unknown[] };
    expect(after.shopping).toHaveLength(0);
  });
});

describe("logging", () => {
  it("never logs titles, codes, session IDs, CSRF tokens or the secret", async () => {
    const s = setup();
    const goodCode = s.code();
    const res = await s.typeCode("/board/login", goodCode, { name: "Kitchen" });
    const cookie = s.cookieFrom(res)!;
    await s.typeCode("/board/login", "123456");
    const t = await s.tasks.add(task({ title: "Secret task title" }), { proposed: true });
    await s.form("/board/actions/complete", { kind: "task", id: t.id, _csrf: csrfTokenFor(cookie) }, cookie);
    await s.form("/board/actions/complete", { kind: "task", id: t.id, _csrf: "bad-token" }, cookie);
    later(s.clock, STEP_SECONDS * 1000);
    const adminCode = s.code();
    await s.typeCode("/board/admin", adminCode, { _csrf: csrfTokenFor(cookie) }, cookie);

    const all = JSON.stringify(s.log.lines);
    for (const secret of [goodCode, adminCode, "123456", cookie, sha256(cookie), csrfTokenFor(cookie), SECRET, "Secret task title", "bad-token"]) {
      expect(all).not.toContain(secret);
    }
    expect(s.log.lines.map((l) => l.message)).toEqual(
      expect.arrayContaining(["board.login_ok", "board.login_failed", "board.action", "board.csrf_failed", "board.admin_ok"]),
    );
  });
});

describe("not set up", () => {
  it("says so on every board page, including login", async () => {
    const app = createApp();
    for (const path of ["/board", "/board/login", "/board/data"]) {
      const res = await app.request(path);
      expect(res.status).toBe(503);
      expect(await res.text()).toContain("Not set up yet");
    }
  });
});
