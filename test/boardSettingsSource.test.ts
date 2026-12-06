import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth } from "../src/board/auth.js";
import { BoardDataService } from "../src/board/data.js";
import { DEFAULT_HOUSE } from "../src/board/house.js";
import type { SettingsBundle } from "../src/board/settingsSheet.js";
import { BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import type { RulesSource } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { FakeCalendarStore, FakeTaskStore } from "./fakes.js";
import { HORSE_HOUSE_SVG } from "./houseFixture.js";

/** Where the board's settings come from (#231): the settings Sheet when there is one, else the rules Doc's lines. */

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

const RULES = `People: Sam is 7, Alex is 1.

Board settings
Bedtime: 19:00
Snow: off
Colour for Sam: red`;

type Read = Awaited<ReturnType<RulesSource["read"]>>;
const source = (read: () => Read): RulesSource => ({ read: async () => read() });
const fresh = (text: string): Read => ({ text, fromFallback: false, fetchedAt: new Date("2026-12-06T14:02:00Z") });

const BOARD = (over: Record<string, unknown> = {}) =>
  Object.entries({
    "Header colours": "navy",
    House: "default",
    "House file": "",
    Colours: "day",
    "Dim from": 21.5 / 24,
    "Dim until": 6.5 / 24,
    "Evening check": 0.75,
    Bedtime: 0.875,
    "Needs sorting is stale after (days)": 2,
    Snow: "on",
    "Board name": "The Smiths' Board",
    ...over,
  });
const sheet = (over: Record<string, unknown> = {}, house: SettingsBundle["house"] = null, people: unknown[][] = [["Sam", "blue", ""], ["Jo", "teal", ""]]) =>
  JSON.stringify({ board: BOARD(over), people, trusted: [], house } satisfies SettingsBundle);

function setup(opts: { at?: string; rules?: RulesSource; sheet?: RulesSource }) {
  const clock = { now: new Date(opts.at ?? "2026-12-06T14:30:00Z") };
  const now = () => clock.now;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const state = new BoardStateService(new MemoryState(), now);
  const data = new BoardDataService({ tasks, calendar, timeZone: "Europe/London", log, now, rules: opts.rules, settingsSheet: opts.sheet });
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
  return { page, data, log, clock };
}

const screenSection = (html: string) => html.slice(html.indexOf("<h2>Settings</h2>"), html.indexOf("</section>", html.indexOf("<h2>Settings</h2>")));

describe("board settings from the settings Sheet (#231)", () => {
  it("uses the Sheet, and ignores the rules Doc's lines", async () => {
    const s = setup({ rules: source(() => fresh(RULES)), sheet: source(() => fresh(sheet())) });
    const settings = await s.data.settings();
    expect(settings).toMatchObject({ palette: "navy", scheme: "day", bedtime: "21:00", snow: true, colours: { sam: "blue", jo: "teal" }, boardName: "The Smiths' Board" });
  });

  it("puts the palette, the colour scheme and the board name on the page", async () => {
    const s = setup({ rules: source(() => fresh(RULES)), sheet: source(() => fresh(sheet())) });
    const html = await s.page("/board");
    expect(html).toContain("--header-green: #1F3A5F; --header-gold: #E3C98A;");
    expect(html).toMatch(/<body class="board">/);
    expect(html).toContain("<title>The Smiths&#39; Board</title>");
    expect(html).toContain(DEFAULT_HOUSE.svg);
  });

  it("shows no drawing with the house off, and the family's own when personalised", async () => {
    const off = setup({ sheet: source(() => fresh(sheet({ House: "off" }))) });
    expect(await off.page("/board")).not.toContain('class="house-svg"');
    const own = setup({ sheet: source(() => fresh(sheet({ House: "personalised" }, { svg: HORSE_HOUSE_SVG }))) });
    const html = await own.page("/board");
    expect(html).toContain('<g id="horse-head" data-pivot="170 80">');
    expect(html).toContain(".house #horse-head { transform-box: view-box; transform-origin: 170px 80px; }");
  });

  it("switches colours at the dim times with auto, but keeps the night touches to the dim window whatever the scheme", async () => {
    const evening = setup({ at: "2026-12-06T22:00:00Z", sheet: source(() => fresh(sheet({ Colours: "auto" }))) });
    expect(await evening.page("/board")).toMatch(/<body class="board night">/);
    const afternoon = setup({ at: "2026-12-06T14:00:00Z", sheet: source(() => fresh(sheet({ Colours: "auto" }))) });
    const html = await afternoon.page("/board");
    expect(html).toMatch(/<body class="board">/);
    expect(html).toContain('data-night="0"');
    const nightAllDay = setup({ at: "2026-12-06T14:00:00Z", sheet: source(() => fresh(sheet({ Colours: "night" }))) });
    const dark = await nightAllDay.page("/board");
    expect(dark).toMatch(/<body class="board night">/);
    expect(dark).toContain('data-night="0"');
  });

  it("gives the screensaver the same palette, house and colours", async () => {
    const s = setup({ sheet: source(() => fresh(sheet({ Colours: "day", "Header colours": "plum" }))) });
    const html = await s.page("/board/screensaver");
    expect(html).toContain("--header-green: #4A2545;");
    expect(html).toMatch(/<body class="saver">/);
    expect(html).toContain(DEFAULT_HOUSE.svg);
  });

  it("says on /board/screen where the settings came from, and that every one was read", async () => {
    const s = setup({ rules: source(() => fresh(RULES)), sheet: source(() => fresh(sheet())) });
    const section = screenSection(await s.page("/board/screen"));
    expect(section).toContain("Read from the settings Sheet, 6 December at 14:02.");
    expect(section).toContain("Every setting was read.");
    expect(section).toContain("doesn&#39;t mention Jo from the People tab");
  });

  it("lists what fell back to its default and why, and logs only the setting's name", async () => {
    const s = setup({ sheet: source(() => fresh(sheet({ Bedtime: "late", House: "personalised" }, { problem: "not-shared" }, [["Sam", "bleu", ""]]))) });
    const section = screenSection(await s.page("/board/screen"));
    expect(section).toContain("Bedtime: couldn&#39;t read it, using 21:00.");
    expect(section).toContain("may not be shared with the board&#39;s service account");
    expect(section).toContain("Sam&#39;s colour isn&#39;t one of the board&#39;s");
    const logged = s.log.lines.filter((l) => l.message === "board.setting_problem");
    expect(logged.map((l) => l.fields)).toEqual([{ setting: "Bedtime" }, { setting: "House file" }, { setting: "People" }]);
    expect(JSON.stringify(s.log.lines)).not.toMatch(/Sam|bleu|late/);
  });

  it("says when it's using the last copy because the Sheet couldn't be read", async () => {
    const s = setup({ sheet: source(() => ({ text: sheet(), fromFallback: true, fetchedAt: new Date("2026-12-05T09:15:00Z") })) });
    expect(screenSection(await s.page("/board/screen"))).toContain("couldn&#39;t be read just now, so the board is using its last copy, from 5 December at 09:15.");
    expect((await s.data.settings()).palette).toBe("navy");
  });

  it("says it's reading the Sheet, not that it failed, when it has just started; and reads it again on the next request", async () => {
    let started = false;
    const s = setup({
      sheet: source(() =>
        started ? fresh(sheet({ "Header colours": "plum" })) : { text: sheet(), fromFallback: true, fetchedAt: new Date("2026-12-05T09:15:00Z"), refreshing: true },
      ),
    });
    expect((await s.data.settings()).palette).toBe("navy");
    const section = screenSection(await s.page("/board/screen"));
    expect(section).toContain("The board has just started, so it&#39;s using its last copy of the settings Sheet, from 5 December at 09:15, while it reads the Sheet again.");
    expect(section).not.toContain("couldn&#39;t be read");
    started = true;
    expect((await s.data.settings()).palette).toBe("plum");
    expect(screenSection(await s.page("/board/screen"))).toContain("Read from the settings Sheet");
  });

  it("uses the defaults, and says so, when the Sheet has never been read", async () => {
    const s = setup({ rules: source(() => fresh(RULES)), sheet: source(() => ({ text: "", fromFallback: true, fetchedAt: null })) });
    const settings = await s.data.settings();
    expect(settings.bedtime).toBe("21:00");
    expect(settings.house).toBe(DEFAULT_HOUSE);
    const section = screenSection(await s.page("/board/screen"));
    expect(section).toContain("Nothing could be read, so the board is using its defaults.");
    expect(section).toContain("Couldn&#39;t read the settings Sheet");
  });
});

describe("board settings without a settings Sheet", () => {
  it("reads the rules Doc's lines as before, with the default look, and says so on /board/screen", async () => {
    const s = setup({ rules: source(() => fresh(RULES)) });
    const settings = await s.data.settings();
    expect(settings).toMatchObject({ bedtime: "19:00", snow: false, colours: { sam: "red" }, palette: "green", scheme: "night", boardName: "Family Board" });
    expect(settings.house).toBe(DEFAULT_HOUSE);
    expect(screenSection(await s.page("/board/screen"))).toContain("From the rules Doc&#39;s Board settings lines: no settings Sheet is set up.");
  });
});

describe("when the Sheet hasn't been read yet", () => {
  it("tries again on the next request, instead of keeping the defaults for 5 minutes", async () => {
    let text = "";
    const s = setup({ sheet: source(() => (text ? fresh(text) : { text: "", fromFallback: true, fetchedAt: null })) });
    expect((await s.data.settings()).palette).toBe("green");
    text = sheet();
    expect((await s.data.settings()).palette).toBe("navy");
    expect(screenSection(await s.page("/board/screen"))).toContain("Read from the settings Sheet");
  });

  it("doesn't blame sharing alone: Google may just have been slow", async () => {
    const s = setup({ sheet: source(() => ({ text: "", fromFallback: true, fetchedAt: null })) });
    expect(screenSection(await s.page("/board/screen"))).toContain("Google may have been slow (it tries again on the next refresh), or the Sheet may not be shared");
  });
});
