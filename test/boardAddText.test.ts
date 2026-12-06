import { describe, expect, it } from "vitest";
import { ActivityRecordSchema, type ActivityEntry, type ActivityRecord } from "../src/activity/log.js";
import { createApp } from "../src/app.js";
import { RateLimiter } from "../src/auth/rateLimit.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth, csrfTokenFor } from "../src/board/auth.js";
import { BoardDataService } from "../src/board/data.js";
import { buildInbox } from "../src/board/inbox.js";
import { ADDS_PER_HOUR, DRAFT_ID } from "../src/board/shared.js";
import { BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { BOARD_SCRIPT } from "../src/board/view.js";
import { CaptureService, type CaptureInput, type CaptureOutcome } from "../src/capture/service.js";
import { memoryLogger } from "../src/log.js";
import { event, extraction, FakeCalendarStore, FakeExtractor, FakeTaskStore, task } from "./fakes.js";
import type { Extraction } from "../src/domain/types.js";

/**
 * Home's "Say or type what to add" box (#87): POST /board/voice-add runs the
 * voice capture with source "board", said by the screen's name.
 */

const KEY = base32Decode(newSecret())!;
const NOW = new Date("2026-11-25T10:00:00Z");

class MemoryState implements VersionedStore<BoardState> {
  value: BoardState = emptyBoardState();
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

/** The activity log, in memory: records what capture adds, and the Inbox reads it. */
class MemoryActivity {
  records: ActivityRecord[] = [];
  async record(entries: ActivityEntry[]) {
    for (const e of entries) {
      this.records.push(ActivityRecordSchema.parse({ ...e, id: `a${this.records.length + 1}`, at: NOW.toISOString() }));
    }
  }
  async list() {
    return this.records;
  }
}

type Capture = (input: CaptureInput) => Promise<CaptureOutcome>;

function setup(options: { capture?: Capture | null; limiter?: RateLimiter; islands?: boolean } = {}) {
  const now = () => NOW;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const state = new BoardStateService(new MemoryState(), now);
  const data = new BoardDataService({ tasks, calendar, timeZone: "Europe/London", log, now });
  const activity = new MemoryActivity();
  const calls: CaptureInput[] = [];
  const fallback: Capture = async (input) => {
    calls.push(input);
    return { summary: "Added loo roll to Shopping." };
  };
  const capture = options.capture === null ? undefined : options.capture ?? fallback;
  const app = createApp({
    board: {
      auth: new BoardAuth({ state, totpKey: KEY, log, now }),
      data,
      actions: new BoardActions({ tasks, calendar, state, log, now, onChange: () => data.clear() }),
      log,
      now,
      activity,
      capture,
      addLimiter: options.limiter,
      islands: options.islands ? { file: "islands.test.js", code: "" } : null,
    },
  });

  async function pair(name = "Kitchen") {
    const c = totp(KEY, NOW);
    const res = await app.request("/board/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ entered: c.slice(0, 5), key: c[5]!, name }).toString(),
    });
    return /fb_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  }
  const add = (cookie: string | null, fields: Record<string, string>) =>
    app.request("/board/voice-add", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: `fb_session=${cookie}` } : {}) },
      body: new URLSearchParams(fields).toString(),
    });
  const api = (cookie: string, body: unknown, csrf = csrfTokenFor(cookie)) =>
    app.request("/board/api/actions/voice-add", {
      method: "POST",
      headers: { Cookie: `fb_session=${cookie}`, "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify(body),
    });
  const get = (path: string, cookie: string) => app.request(path, { headers: { Cookie: `fb_session=${cookie}` } });

  return { app, log, tasks, calendar, data, activity, calls, pair, add, api, get };
}

describe("Home's add box", () => {
  it("is on Home when capture is set up, as a plain form, and not when it isn't", async () => {
    const s = setup();
    const cookie = await s.pair();
    const html = await (await s.get("/board", cookie)).text();
    expect(html).toContain('action="/board/voice-add"');
    expect(html).toContain("Say or type what to add");
    expect(html).toContain(`id="${DRAFT_ID}"`);
    expect(html).toContain('maxlength="1000"');
    // Closed under "+ Add", at the top of Home, above This week (#152).
    expect(html).toMatch(/<details id="fb-add" class="addtoggle"><summary class="btn primary">\+ Add<\/summary>/);
    expect(html.indexOf('id="fb-add"')).toBeLessThan(html.indexOf('id="h-week"'));
    expect(html.indexOf(`id="${DRAFT_ID}"`)).toBeLessThan(html.indexOf("</details>"));

    const off = setup({ capture: null });
    const offCookie = await off.pair();
    expect(await (await off.get("/board", offCookie)).text()).not.toContain("/board/voice-add");
    const res = await off.add(offCookie, { _csrf: csrfTokenFor(offCookie), text: "loo roll" });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/board?msg=not-allowed");
  });

  it("reaches capture with source board and the screen's name, and shows the summary, not in the address", async () => {
    const s = setup();
    const cookie = await s.pair("Hall");
    const res = await s.add(cookie, { _csrf: csrfTokenFor(cookie), text: "  add loo roll\n and a PE kit   reminder for Friday " });
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
    expect(s.calls).toEqual([{ text: "add loo roll and a PE kit reminder for Friday", from: "Hall", source: "board" }]);
    const html = await res.text();
    expect(html).toContain("Added loo roll to Shopping.");
    expect(html).toContain('href="/board"');
  });

  it("refuses no session, and a missing or wrong CSRF token, without calling capture", async () => {
    const s = setup();
    const cookie = await s.pair();
    const noSession = await s.add(null, { text: "loo roll" });
    expect(noSession.status).toBe(302);
    expect(noSession.headers.get("location")).toBe("/board/login");
    expect((await s.add(cookie, { text: "loo roll" })).status).toBe(403);
    expect((await s.add(cookie, { _csrf: "wrong", text: "loo roll" })).status).toBe(403);
    expect(s.calls).toHaveLength(0);
  });

  it("refuses empty or over-long text, keeping what was typed", async () => {
    const s = setup();
    const cookie = await s.pair();
    const csrf = csrfTokenFor(cookie);
    expect((await s.add(cookie, { _csrf: csrf, text: "   \n " })).status).toBe(400);
    const long = await s.add(cookie, { _csrf: csrf, text: "a".repeat(1001) });
    expect(long.status).toBe(400);
    expect(await long.text()).toContain("a".repeat(1000));
    expect((await s.add(cookie, { _csrf: csrf, text: "a".repeat(1000) })).status).toBe(200);
    expect(s.calls).toHaveLength(1);
  });

  it(`limits each screen to ${ADDS_PER_HOUR} an hour`, async () => {
    const s = setup({ limiter: new RateLimiter(2, 60 * 60_000) });
    const cookie = await s.pair();
    const csrf = csrfTokenFor(cookie);
    expect((await s.add(cookie, { _csrf: csrf, text: "one" })).status).toBe(200);
    expect((await s.add(cookie, { _csrf: csrf, text: "two" })).status).toBe(200);
    const third = await s.add(cookie, { _csrf: csrf, text: "three" });
    expect(third.status).toBe(429);
    const html = await third.text();
    expect(html).toContain("Too many adds in a row");
    expect(html).toContain(">three</textarea>");
    expect(s.calls).toHaveLength(2);
  });

  it("a failed capture shows a message and keeps the words", async () => {
    const thrown = setup({
      capture: async () => {
        throw new Error("boom");
      },
    });
    const cookie = await thrown.pair();
    const res = await thrown.add(cookie, { _csrf: csrfTokenFor(cookie), text: "loo roll" });
    expect(res.status).toBe(503);
    const html = await res.text();
    expect(html).toContain("Something went wrong");
    expect(html).toContain(">loo roll</textarea>");

    const unsaved = setup({ capture: async () => ({ summary: "Sorry, I couldn't save that just now.", nothingSaved: true }) });
    const c2 = await unsaved.pair();
    const res2 = await unsaved.add(c2, { _csrf: csrfTokenFor(c2), text: "loo roll" });
    expect(res2.status).toBe(503);
    const html2 = await res2.text();
    expect(html2).toContain("couldn&#39;t save that");
    expect(html2).toContain(">loo roll</textarea>");
    expect(html2).not.toContain("<h1>Added</h1>");
  });

  it("too little to go on: asks again, with the words kept", async () => {
    const s = setup({ capture: async () => ({ summary: "What should I add?", heardTooLittle: true }) });
    const cookie = await s.pair();
    const html = await (await s.add(cookie, { _csrf: csrfTokenFor(cookie), text: "add" })).text();
    expect(html).toContain("What should I add?");
    expect(html).toContain(">add</textarea>");
  });

  it("never logs the words or the summary", async () => {
    const secret = "surprise party for Alex";
    for (const capture of [
      async () => ({ summary: `Added ${secret}.` }),
      async () => {
        throw new Error(secret);
      },
    ] as Capture[]) {
      const s = setup({ capture });
      const cookie = await s.pair();
      await s.add(cookie, { _csrf: csrfTokenFor(cookie), text: secret });
      const logged = JSON.stringify(s.log.lines);
      expect(logged).toContain("board.voice_add");
      expect(logged).not.toContain("surprise");
    }
  });
});

describe("Home's add box, with the real capture service", () => {
  it("saves the items, says Said by the screen, and they show in the Inbox as New", async () => {
    const holder: { service?: CaptureService } = {};
    const s = setup({ capture: (input) => holder.service!.capture(input) });
    holder.service = new CaptureService({
      extractor: new FakeExtractor(
        extraction({
          tasks: [
            task({ title: "Loo roll", project: "Shopping" }),
            task({ title: "PE kit", project: "Kids", dueDate: "2026-11-27" }),
          ],
        }),
      ),
      tasks: s.tasks,
      calendar: s.calendar,
      timeZone: "Europe/London",
      now: () => NOW,
      log: memoryLogger(),
      activity: s.activity,
    });
    const cookie = await s.pair("Kitchen");
    const res = await s.add(cookie, { _csrf: csrfTokenFor(cookie), text: "add loo roll and a PE kit reminder for Friday" });
    expect(res.status).toBe(200);
    expect(s.tasks.tasks.map((t) => t.title).sort()).toEqual(["Loo roll", "PE kit"]);
    expect(s.activity.records.every((r) => r.source.type === "voice" && r.source.label === "Said by Kitchen")).toBe(true);

    const inbox = buildInbox(await s.data.get(), s.activity.records, NOW);
    const pe = inbox.entries.find((e) => e.item.title === "PE kit");
    expect(pe).toMatchObject({ type: "new", sourceLabel: "Said by Kitchen" });
  });
});

describe("the board's script and half-typed words", () => {
  it("doesn't reload while the add box has words in it, and carries them over a swap", () => {
    expect(BOARD_SCRIPT).toContain(`document.getElementById("${DRAFT_ID}")`);
    // (boardScript.test.ts runs it: the hold, and the words kept after the 10-minute limit.)
    expect(BOARD_SCRIPT).toMatch(/if \(typing\(\) \|\| draft\(\)\) \{ return true; \}/);
    expect(BOARD_SCRIPT).toMatch(/if \(box\) \{ box\.value = words; \}/);
  });
});

/** The board with the real capture service, answering with `answer`. */
function withRealCapture(answer: Extraction) {
  const holder: { service?: CaptureService } = {};
  const s = setup({ capture: (input) => holder.service!.capture(input) });
  holder.service = new CaptureService({
    extractor: new FakeExtractor(answer),
    tasks: s.tasks,
    calendar: s.calendar,
    timeZone: "Europe/London",
    now: () => NOW,
    log: memoryLogger(),
    activity: s.activity,
  });
  return s;
}

describe("the add box's JSON route (#101)", () => {
  it("with the islands, the plain form is still there underneath as the fallback", async () => {
    const s = setup({ islands: true });
    const cookie = await s.pair();
    const html = await (await s.get("/board", cookie)).text();
    const island = html.indexOf('data-island="add"');
    expect(island).toBeGreaterThan(-1);
    expect(html.indexOf('action="/board/voice-add"', island)).toBeGreaterThan(island);
    // The no-JavaScript route still answers with its page.
    const res = await s.add(cookie, { _csrf: csrfTokenFor(cookie), text: "loo roll" });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Added loo roll to Shopping.");
  });

  it("says where each saved item went: Shopping, a task's project with its date, and the calendar", async () => {
    const s = withRealCapture(
      extraction({
        tasks: [
          task({ title: "Loo roll", project: "Shopping", dueDate: "2026-11-27" }),
          task({ title: "PE kit reminder", project: "Kids", dueDate: "2026-11-27", inferred: true }),
        ],
        events: [event({ title: "Party", date: "2026-11-28", startTime: "16:00" })],
      }),
    );
    const cookie = await s.pair();
    const res = await s.api(cookie, { text: "add loo roll and a PE kit reminder for Friday, and a party Saturday at 4pm" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.added).toEqual(
      expect.arrayContaining([
        // From what was saved: Shopping drops the due date Claude gave.
        { title: "Loo roll", where: "Shopping", date: null, check: false },
        { title: "PE kit reminder", where: "Kids", date: "2026-11-27", check: true },
        { title: "Party", where: "calendar", date: "2026-11-28", check: false },
      ]),
    );
    expect(body.added).toHaveLength(3);
  });

  it("reports an event the calendar wouldn't take as the Admin task it became", async () => {
    const s = withRealCapture(extraction({ events: [event({ title: "Party", date: "2026-11-28" })] }));
    s.calendar.failWith = new Error("calendar down");
    const cookie = await s.pair();
    const body = await (await s.api(cookie, { text: "party saturday" })).json();
    expect(body.added).toHaveLength(1);
    expect(body.added[0]).toMatchObject({ where: "Admin", check: true });
  });

  it("refuses without the header token, a wrong token, or empty or over-long text", async () => {
    const s = setup();
    const cookie = await s.pair();
    const noHeader = await s.app.request("/board/api/actions/voice-add", {
      method: "POST",
      headers: { Cookie: `fb_session=${cookie}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ text: "loo roll" }),
    });
    expect(noHeader.status).toBe(403);
    expect((await s.api(cookie, { text: "loo roll" }, "wrong")).status).toBe(403);
    expect((await s.api(cookie, { text: "  " })).status).toBe(400);
    expect((await s.api(cookie, { text: "a".repeat(1001) })).status).toBe(400);
    expect((await s.api(cookie, { words: "loo roll" })).status).toBe(400);
    expect(s.calls).toHaveLength(0);
  });

  it("shares the form route's limit", async () => {
    const s = setup({ limiter: new RateLimiter(2, 60 * 60_000) });
    const cookie = await s.pair();
    await s.add(cookie, { _csrf: csrfTokenFor(cookie), text: "one" });
    expect((await s.api(cookie, { text: "two" })).status).toBe(200);
    const third = await s.api(cookie, { text: "three" });
    expect(third.status).toBe(429);
    expect(await third.json()).toMatchObject({ ok: false, outcome: "too-many", reason: "Too many adds in a row. Please try again later." });
  });

  it("a failed capture says so with a reason, and nothing about the words is logged", async () => {
    const secret = "surprise party for Alex";
    const thrown = setup({
      capture: async () => {
        throw new Error(secret);
      },
    });
    const cookie = await thrown.pair();
    const res = await thrown.api(cookie, { text: secret });
    expect(await res.json()).toMatchObject({ ok: false, outcome: "failed", reason: "Something went wrong. Please try again." });
    expect(JSON.stringify(thrown.log.lines)).not.toContain("surprise");

    const unsaved = setup({ capture: async () => ({ summary: "Sorry, I couldn't save that just now.", nothingSaved: true, saved: [] }) });
    const c2 = await unsaved.pair();
    expect(await (await unsaved.api(c2, { text: secret })).json()).toMatchObject({ ok: false, reason: "Sorry, I couldn't save that just now." });

    const again = setup({ capture: async () => ({ summary: "What should I add?", heardTooLittle: true }) });
    const c3 = await again.pair();
    expect(await (await again.api(c3, { text: "add" })).json()).toMatchObject({ ok: false, outcome: "not-understood", reason: "What should I add?" });
  });

  it("answers not-allowed when capture isn't set up", async () => {
    const s = setup({ capture: null });
    const cookie = await s.pair();
    expect(await (await s.api(cookie, { text: "loo roll" })).json()).toMatchObject({ ok: false, outcome: "not-allowed" });
  });
});
