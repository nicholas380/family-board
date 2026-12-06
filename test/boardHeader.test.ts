import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth } from "../src/board/auth.js";
import { BoardDataService } from "../src/board/data.js";
import { BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { DEFAULT_HOUSE } from "../src/board/house.js";
import { handAngles } from "../src/board/view.js";
import { driftOffset, SCREENSAVER_DRIFT } from "../src/board/screensaver.js";
import { memoryLogger } from "../src/log.js";
import { FakeCalendarStore, FakeTaskStore, task } from "./fakes.js";

/** The board's fixed top block (#36) and analogue clock (#52), as the server renders them. */

const KEY = base32Decode(newSecret())!;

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

function setup(at: string) {
  const clock = { now: new Date(at) };
  const now = () => clock.now;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const state = new BoardStateService(new MemoryState(), now);
  const data = new BoardDataService({ tasks, calendar, timeZone: "Europe/London", log, now });
  const app = createApp({
    board: {
      auth: new BoardAuth({ state, totpKey: KEY, log, now }),
      data,
      actions: new BoardActions({ tasks, calendar, state, log, now, onChange: () => data.clear() }),
      log,
      now,
      timeZone: "Europe/London",
    },
  });
  // Signs in once: a code can't be used twice.
  let cookie: string | undefined;
  async function page(path = "/board") {
    if (!cookie) {
      const c = totp(KEY, clock.now);
      const login = await app.request("/board/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name: "Kitchen", entered: c.slice(0, 5), key: c[5]! }).toString(),
      });
      cookie = /fb_session=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")![1]!;
    }
    return (await app.request(path, { headers: { Cookie: `fb_session=${cookie}` } })).text();
  }
  return { tasks, page, app };
}

/** The <div id="fb-top"> block: from its start to the content's <main>. */
function topBlock(html: string) {
  const start = html.indexOf('<div id="fb-top" class="top">');
  const main = html.indexOf('<main class="content">');
  return { start, main, block: html.slice(start, main) };
}

const angle = (html: string, id: string) => Number(new RegExp(`id="${id}"[^>]*transform="rotate\\(([0-9.]+) 100 100\\)"`).exec(html)?.[1]);

describe("fixed top block (#36)", () => {
  it("holds the header, the attention strip and the tabs, and the content is outside it", async () => {
    const s = setup("2026-11-23T18:30:00Z");
    // Overdue, so the strip shows.
    await s.tasks.add(task({ title: "Return the library book", project: "Kids", dueDate: "2026-11-20" }), { proposed: false });
    const html = await s.page("/board/tasks");
    const { start, main, block } = topBlock(html);
    expect(start).toBeGreaterThan(-1);
    expect(main).toBeGreaterThan(start);
    expect(block).toContain('<header class="band">');
    expect(block).toContain('<div class="strip"');
    expect(block).toContain('<nav class="tabs"');
    const row = /<a class="title tap" href="[^"]*">Return the library book<\/a>/;
    expect(block).not.toMatch(row);
    // The rows are in the content, after the block.
    expect(html.search(row)).toBeGreaterThan(main);
  });

  it("is sticky in the CSS, with a solid ground behind it, nothing above it cutting it off, and room for linked rows", async () => {
    const html = await setup("2026-11-23T09:00:00Z").page();
    expect(html).toMatch(/\.top \{ position: sticky; top: 0; z-index: \d+; background: #F3F0E8;/);
    expect(html).toContain(".night .top { background: #121A16; }");
    expect(html).toMatch(/html \{ scroll-padding-top: \d+px; \}/);
    // Sticky stops working inside anything with overflow set.
    expect(html).not.toMatch(/(#fb|body\.board|html, body|body) \{[^}]*overflow/);
    expect(html).not.toMatch(/\b\d+(dvh|svh)\b/);
  });
});

describe("house drawing (#40)", () => {
  it("puts the default house inline in the header, with its groups, when the family hasn't chosen another (#231)", async () => {
    const s = setup("2026-11-23T18:30:00Z");
    const html = await s.page("/board");
    const house = html.slice(html.indexOf('<div class="house"'), html.indexOf('<div class="clock">'));
    expect(house).toContain(DEFAULT_HOUSE.svg);
    expect(house).toContain('<g id="chimney"');
    expect(house).not.toContain('<g id="horse-head"');
    expect(html.match(/class="house-svg"/g)).toHaveLength(1);
  });
});

describe("header moments' motion check", () => {
  it("is linked from /board/screen and shown only with ?check=moments, with its script under the page's nonce", async () => {
    const s = setup("2026-11-23T11:30:00Z");
    expect(await s.page("/board/screen")).toContain('href="/board?check=moments"');
    const plain = await s.page("/board");
    expect(plain).not.toContain('id="fb-check"');
    const html = await s.page("/board?check=moments");
    expect(html).toContain('id="fb-check"');
    expect(html).toMatch(/<script nonce="[^"]+">\s*\(function \(\) \{\s*var rows = document.getElementById\("fb-check-rows"\)/);
    // With no JavaScript, the page goes back to the plain board at the next refresh.
    expect(html).toMatch(/<meta http-equiv="refresh" content="60;url=\/board"/);
  });
});

describe("speed check (#202)", () => {
  it("is linked from /board/screen and shown only with ?check=speed, going back to the plain board at the next refresh", async () => {
    const s = setup("2026-11-23T11:30:00Z");
    expect(await s.page("/board/screen")).toContain('href="/board?check=speed"');
    expect(await s.page("/board")).not.toContain('id="fb-speed"');
    const html = await s.page("/board?check=speed");
    expect(html).toContain('id="fb-speed"');
    expect(html).toMatch(/<meta http-equiv="refresh" content="60;url=\/board"/);
  });
});

describe("analogue clock (#52)", () => {
  it("works out the hands' angles", () => {
    expect(handAngles("00:00")).toEqual({ hour: 0, minute: 0 });
    expect(handAngles("03:00")).toEqual({ hour: 90, minute: 0 });
    expect(handAngles("07:39")).toEqual({ hour: 229.5, minute: 234 });
    expect(handAngles("12:30")).toEqual({ hour: 15, minute: 180 });
    expect(handAngles("23:59")).toEqual({ hour: 359.5, minute: 354 });
  });

  const cases: [string, string, number, number][] = [
    ["midnight in winter (GMT)", "2026-11-24T00:00:00Z", 0, 0],
    ["03:00 GMT", "2026-11-24T03:00:00Z", 90, 0],
    ["07:39 GMT", "2026-11-24T07:39:00Z", 229.5, 234],
    ["12:30 GMT", "2026-11-24T12:30:00Z", 15, 180],
    ["23:59 GMT", "2026-11-24T23:59:00Z", 359.5, 354],
    // Clocks go forward at 01:00 GMT on Sunday 28 March 2027.
    ["07:39 the Saturday before (GMT)", "2027-03-27T07:39:00Z", 229.5, 234],
    ["07:39 London time on Monday 29 March 2027 (BST: 06:39 UTC)", "2027-03-29T06:39:00Z", 229.5, 234],
    ["00:30 BST, just after the change", "2027-03-28T01:30:00Z", 75, 180],
  ];
  for (const [name, at, hour, minute] of cases) {
    it(`draws the hands at the render time in Europe/London: ${name}`, async () => {
      const html = await setup(at).page();
      expect(angle(html, "fb-hour")).toBe(hour);
      expect(angle(html, "fb-minute")).toBe(minute);
    });
  }

  it("says the time as text, keeps the date, and leaves the footer's Updated line as it was", async () => {
    const html = await setup("2026-11-24T07:39:00Z").page();
    expect(html).toMatch(/<svg id="fb-clock" class="dial"[^>]*role="img" aria-label="Time 07:39" data-now-min="459"/);
    expect(html).toContain('<span class="day">Tuesday</span><span class="dm">24 November</span>');
    expect(html).toContain('<span id="fb-updated" class="updated" data-time="07:39">Updated 07:39</span>');
    expect(html).not.toContain('class="time"');
    expect(html).not.toContain(".clock .time");
  });
});

describe("screensaver (/board/screensaver)", () => {
  it("is the house and its moments on the header's green, under the page's nonce, with no tabs or data", async () => {
    const s = setup("2026-11-23T09:00:00Z");
    await s.tasks.add(task({ title: "Pay the window cleaner" }), { proposed: false });
    const html = await s.page("/board/screensaver");
    // The night green all day (#160); the night touches only once the board dims.
    expect(html).toContain('<body class="saver night">');
    expect(html).toContain('id="fb-house"');
    expect(html).toContain('data-night="0"');
    expect(html).toContain('class="house-svg"');
    expect(html).toContain('class="mo-lane"');
    expect(html).toContain("background: var(--header-green)");
    expect(html).toContain("window.fbMoments");
    expect(html).toMatch(/<script nonce="[^"]+">/);
    expect(html).toContain('<meta http-equiv="refresh" content="600"/>');
    expect(html).not.toContain("Pay the window cleaner");
    expect(html).not.toContain('class="tabs"');
  });

  it("uses the night moments once the board dims", async () => {
    const html = await setup("2026-11-23T22:30:00Z").page("/board/screensaver");
    expect(html).toContain('<body class="saver night">');
    expect(html).toContain('data-night="1"');
    expect(html).toContain('class="owl"');
  });

  it("needs a signed-in screen", async () => {
    const res = await setup("2026-11-23T09:00:00Z").app.request("/board/screensaver");
    expect(res.status).toBe(302);
  });

  it("starts the drift where the time of day says, so reloads don't reset it", () => {
    expect(driftOffset("00:00")).toBe(0);
    expect(driftOffset("09:10")).toBe((10 * 60) % SCREENSAVER_DRIFT.seconds);
    expect(driftOffset("09:40")).toBe(10 * 60);
    expect(driftOffset("23:59")).toBeLessThan(SCREENSAVER_DRIFT.seconds);
  });
});
