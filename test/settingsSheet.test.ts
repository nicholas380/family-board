import { describe, expect, it } from "vitest";
import { DEFAULT_HOUSE } from "../src/board/house.js";
import { DEFAULT_SETTINGS } from "../src/board/settings.js";
import { namesNotInRules, parseSettingsBundle, readTrustedSenders, type SettingsBundle, sheetDayMonth, sheetTime, trustedByList } from "../src/board/settingsSheet.js";
import { HOUSE_FILE_MAX_BYTES } from "../src/board/svgClean.js";
import { driveFileId, settingsSheetReader } from "../src/integrations/googleSettingsSheet.js";
import { HORSE_HOUSE_SVG } from "./houseFixture.js";

/** The board settings from a family's settings Sheet (#231): the template's layout, read as the Sheets API gives it. */

/** The Board tab as the template has it, with times and dates as the API's serial numbers. */
const BOARD: unknown[][] = [
  ["Setting", "Value", "What it does"],
  ["Header colours", "navy", "…"],
  ["House", "default", "…"],
  ["House file", "", "…"],
  ["Colours", "auto", "…"],
  ["Dim from", 22 / 24, "…"],
  ["Dim until", 0.25, "…"],
  ["Evening check", 0.75, "…"],
  ["Bedtime", 20.5 / 24, "…"],
  ["Needs sorting is stale after (days)", 3, "…"],
  ["Snow", "off", "…"],
  ["Board name", "The Smiths' Board", "…"],
];
/** 18 September 2015, as a date cell. */
const SEPT_18 = 42265;
const PEOPLE: unknown[][] = [
  ["Name", "Colour", "Birthday"],
  ["Sam", "blue", SEPT_18],
  ["Alex", "teal", ""],
  ["", "", ""],
  ["Jo", "", "3 March"],
];
const bundle = (over: Partial<SettingsBundle> = {}): SettingsBundle => ({ board: BOARD, people: PEOPLE, trusted: [["Address or domain", "Who it's about"]], house: null, ...over });
const withRow = (label: string, value: unknown) => BOARD.map((r) => (r[0] === label ? [label, value] : r));

describe("reading the settings Sheet", () => {
  it("reads every setting from a typical Sheet, with nothing to report", () => {
    const { settings, problems } = parseSettingsBundle(bundle());
    expect(problems).toEqual([]);
    expect(settings).toMatchObject({
      palette: "navy",
      scheme: "auto",
      dimFrom: "22:00",
      dimUntil: "06:00",
      eveningCheck: "18:00",
      bedtime: "20:30",
      staleDays: 3,
      snow: false,
      boardName: "The Smiths' Board",
      names: ["Sam", "Alex", "Jo"],
      colours: { sam: "blue", alex: "teal" },
      birthdays: [
        { name: "sam", month: 9, day: 18 },
        { name: "jo", month: 3, day: 3 },
      ],
    });
    expect(settings.house).toBe(DEFAULT_HOUSE);
  });

  it("finds rows by label, in any order, with blank rows and odd spacing or capitals", () => {
    const shuffled = [["  bedtime ", 0.875], [], ["HEADER COLOURS", "Plum"], ["", ""], ["snow", "ON"]];
    const { settings } = parseSettingsBundle(bundle({ board: shuffled }));
    expect(settings).toMatchObject({ bedtime: "21:00", palette: "plum", snow: true });
  });

  it("falls back for one setting only, and says why, without the value", () => {
    const board = withRow("Bedtime", "late").map((r) => (r[0] === "Header colours" ? ["Header colours", "pink"] : r)).map((r) => (r[0] === "Snow" ? ["Snow", ""] : r));
    const { settings, problems } = parseSettingsBundle(bundle({ board }));
    expect(settings).toMatchObject({ bedtime: DEFAULT_SETTINGS.bedtime, palette: "green", snow: true, dimFrom: "22:00" });
    expect(problems).toEqual([
      { setting: "Header colours", message: "Header colours: couldn't read it, using green." },
      { setting: "Bedtime", message: "Bedtime: couldn't read it, using 21:00." },
      { setting: "Snow", message: "Snow: blank, using on." },
    ]);
  });

  it("uses every default, and reports each one, for an empty Sheet", () => {
    const { settings, problems } = parseSettingsBundle({ board: [], people: [], trusted: [], house: null });
    expect({ ...settings, house: null }).toEqual({ ...DEFAULT_SETTINGS, house: null });
    expect(settings.house).toBe(DEFAULT_HOUSE);
    expect(problems.map((p) => p.setting)).toEqual(["Header colours", "Colours", "Dim from", "Dim until", "Evening check", "Bedtime", "Needs sorting is stale after (days)", "Snow", "House"]);
  });

  it("checks the stale days again: a whole number from 1 to 30", () => {
    for (const bad of [0, 31, 2.5, "two"]) expect(parseSettingsBundle(bundle({ board: withRow("Needs sorting is stale after (days)", bad) })).settings.staleDays).toBe(2);
    expect(parseSettingsBundle(bundle({ board: withRow("Needs sorting is stale after (days)", "7") })).settings.staleDays).toBe(7);
  });

  it("keeps a board name to 40 characters, and the default when blank", () => {
    expect(parseSettingsBundle(bundle({ board: withRow("Board name", "x".repeat(41)) })).settings.boardName).toBe("Family Board");
    expect(parseSettingsBundle(bundle({ board: withRow("Board name", "") })).settings.boardName).toBe("Family Board");
  });

  it("reports People rows it can't use, and keeps the rest", () => {
    const people = [["Name", "Colour", "Birthday"], ["Sam", "bleu", "someday"], ["<b>", "blue", ""], ["sam", "red", ""]];
    const { settings, problems } = parseSettingsBundle(bundle({ people }));
    expect(settings.names).toEqual(["Sam"]);
    expect(settings.colours).toEqual({});
    expect(problems.map((p) => p.message)).toEqual([
      "People: Sam's colour isn't one of the board's, so it picks one.",
      "People: couldn't read Sam's birthday.",
      'People: "<b>" isn\'t a name the board can use (letters, spaces, hyphens and apostrophes, up to 31).',
    ]);
    // Names are the family's: never in the setting, which is what the logs get.
    expect(problems.every((p) => p.setting === "People")).toBe(true);
  });
});

describe("times and dates from the Sheet", () => {
  it.each([
    [0, "00:00"],
    [0.5, "12:00"],
    [21.5 / 24, "21:30"],
    [0.99999, "00:00"],
    ["21:30", "21:30"],
    ["9.15", "09:15"],
    ["9pm", "21:00"],
    ["12am", "00:00"],
    ["9:30 pm", "21:30"],
  ])("reads %s as %s", (cell, time) => expect(sheetTime(cell)).toBe(time));

  it.each([[1], [-0.1], ["25:00"], ["13pm"], ["9"], [null], [true]])("can't read %s as a time", (cell) => expect(sheetTime(cell)).toBeNull());

  it("reads a date cell's day and month, leap days included, and text dates", () => {
    expect(sheetDayMonth(SEPT_18)).toEqual({ month: 9, day: 18 });
    expect(sheetDayMonth(45351)).toEqual({ month: 2, day: 29 }); // 29 Feb 2024
    expect(sheetDayMonth("18/9")).toEqual({ month: 9, day: 18 });
    expect(sheetDayMonth(0)).toBeNull();
    expect(sheetDayMonth("soon")).toBeNull();
  });
});

describe("the house setting", () => {
  it("shows no house for off, and the family's own for personalised", () => {
    expect(parseSettingsBundle(bundle({ board: withRow("House", "off") })).settings.house).toBeNull();
    const own = parseSettingsBundle(bundle({ board: withRow("House", "personalised"), house: { svg: HORSE_HOUSE_SVG } }));
    expect(own.problems).toEqual([]);
    expect(own.settings.house?.horse).not.toBeNull();
  });

  it.each([
    [{ problem: "no-file" } as const, "House file is blank"],
    [{ problem: "bad-link" } as const, "isn't a Google Drive link"],
    [{ problem: "not-shared" } as const, "may not be shared"],
    [{ problem: "too-big" } as const, "too big (the most is 100 KB)"],
    [{ problem: "not-svg" } as const, "isn't an SVG drawing"],
    [{ svg: "<svg><script>x</script></svg>" }, "isn't an SVG drawing"],
    [{ svg: '<svg viewBox="0 0 10 10"><script>x</script></svg>' }, "nothing the board can draw"],
    [{ svg: '<svg viewBox="0 0 10 10"><!DOCTYPE x></svg>' }, "couldn't be read safely"],
  ])("shows the default house, and says why, when the house file is %j", (house, why) => {
    const { settings, problems } = parseSettingsBundle(bundle({ board: withRow("House", "personalised"), house }));
    expect(settings.house).toBe(DEFAULT_HOUSE);
    expect(problems).toHaveLength(1);
    expect(problems[0]!.setting).toBe("House file");
    expect(problems[0]!.message).toContain(why);
  });
});

describe("the Trusted senders tab (#237)", () => {
  it("reads addresses and domains, lower-cased, skipping the header and blank rows", () => {
    const { senders, problems } = readTrustedSenders([
      ["Address or domain", "Who it's about"],
      [" Office@School.Example ", "Sam"],
      [""],
      [],
      ["nursery.example.co.uk"],
    ]);
    expect(senders).toEqual([{ address: "office@school.example" }, { domain: "nursery.example.co.uk" }]);
    expect(problems).toEqual([]);
  });

  it.each([["@school.example"], ["Mrs Smith"], ["school"], ["office@"], ["https://school.example"], ["a@b@school.example"], [42]])(
    "skips %s, and says so for the screen page only",
    (cell) => {
      const { senders, problems } = readTrustedSenders([[cell]]);
      expect(senders).toEqual([]);
      expect(problems).toHaveLength(1);
      expect(problems[0]!.setting).toBe("Trusted senders");
      expect(problems[0]!.message).toContain("skipped");
    },
  );

  it("gives null with no tab, so the rules Doc decides, and says so", () => {
    const { senders, problems } = readTrustedSenders(null);
    expect(senders).toBeNull();
    expect(problems[0]!.message).toContain("rules Doc");
  });

  it("trusts nobody from an empty tab", () => {
    expect(readTrustedSenders([]).senders).toEqual([]);
  });

  it("puts the tab's problems with the other settings', for /board/screen", () => {
    const { problems } = parseSettingsBundle(bundle({ trusted: [["Address or domain"], ["@school.example"]] }));
    expect(problems.map((p) => p.setting)).toEqual(["Trusted senders"]);
    expect(parseSettingsBundle(bundle({ trusted: null })).problems.map((p) => p.setting)).toEqual(["Trusted senders"]);
  });

  it.each([
    ["office@school.example", true],
    ["OFFICE@School.Example", true],
    ["head@school.example", false],
    ["anyone@nursery.example", true],
    ["office@sub.nursery.example", false],
    ["office@nursery.example.evil.com", false],
    ["nursery.example", false],
    ["", false],
  ])("matches %s: %s", (address, trusted) => {
    expect(trustedByList(address, [{ address: "office@school.example" }, { domain: "nursery.example" }])).toBe(trusted);
  });
});

describe("names the rules Doc doesn't mention", () => {
  it("lists People names the Doc never mentions, as whole words, ignoring case", () => {
    expect(namesNotInRules(["Sam", "Alex", "Jo"], "Sam is 7. ALEX goes to nursery. Joanna is Gran.")).toEqual(["Jo"]);
    expect(namesNotInRules(["Sam"], "")).toEqual([]);
  });
});

/** A fake fetch that answers by URL and records what was asked. */
function fakeFetch(answers: Record<string, () => Response>) {
  const calls: string[] = [];
  const f = (async (url: string | URL) => {
    const u = String(url);
    calls.push(u);
    const key = Object.keys(answers).find((k) => u.includes(k));
    if (!key) throw new Error(`Unexpected request: ${u}`);
    return answers[key]!();
  }) as typeof fetch;
  return { f, calls };
}
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const FILE_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const values = (house: string, file = "") => json({ valueRanges: [{ values: withRow("House", house).map((r) => (r[0] === "House file" ? ["House file", file] : r)) }, { values: PEOPLE }] });

const tabs = (...titles: string[]) => json({ sheets: titles.map((title) => ({ properties: { title } })) });
const OLD_TABS = tabs("Board", "People", "Houses");

describe("reading the Sheet and the house file from Google", () => {
  const reader = (answers: Record<string, () => Response>) => {
    const { f, calls } = fakeFetch({ "fields=sheets": OLD_TABS, ...answers });
    const read = settingsSheetReader({ sheetId: "SHEET_ID_1234567890abcdef", getSheetsToken: async () => "s", getDriveToken: async () => "d", fetch: f });
    return { read: async () => JSON.parse(await read()) as SettingsBundle, calls };
  };

  it("reads both tabs as numbers, not the Sheet's display format, and no file for the default house", async () => {
    const { read, calls } = reader({ "values:batchGet": values("default") });
    const b = await read();
    expect(b.house).toBeNull();
    expect(b.people).toEqual(PEOPLE);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER");
    expect(calls[1]).toContain(`ranges=${encodeURIComponent("Board!A1:B60")}`);
  });

  it("gives null for trusted senders when the Sheet has no Trusted senders tab, and doesn't ask for it", async () => {
    const { read, calls } = reader({ "values:batchGet": values("default") });
    expect((await read()).trusted).toBeNull();
    expect(calls[1]).not.toContain("Trusted");
  });

  it("reads the Trusted senders tab when there is one, whatever its capitals", async () => {
    const rows = [["Address or domain"], ["office@school.example"], ["school.example"]];
    const { read, calls } = reader({
      "fields=sheets": tabs("Board", "People", "trusted Senders", "Houses"),
      "values:batchGet": json({ valueRanges: [{ values: BOARD }, { values: PEOPLE }, { values: rows }] }),
    });
    expect((await read()).trusted).toEqual(rows);
    expect(calls[1]).toContain(`ranges=${encodeURIComponent("'trusted Senders'!A1:A200")}`);
  });

  it("gives an empty list, not null, for an empty Trusted senders tab", async () => {
    const { read } = reader({
      "fields=sheets": tabs("Board", "People", "Trusted senders"),
      "values:batchGet": json({ valueRanges: [{ values: BOARD }, { values: PEOPLE }, {}] }),
    });
    expect((await read()).trusted).toEqual([]);
  });

  it("reads the personalised house's file, by a Drive link", async () => {
    const { read, calls } = reader({
      "values:batchGet": values("personalised", `https://drive.google.com/file/d/${FILE_ID}/view?usp=sharing`),
      "fields=size": json({ size: "5711", mimeType: "image/svg+xml" }),
      "alt=media": () => new Response(HORSE_HOUSE_SVG),
    });
    expect((await read()).house).toEqual({ svg: HORSE_HOUSE_SVG });
    expect(calls.filter((c) => c.includes(FILE_ID))).toHaveLength(2);
  });

  it.each([
    ["a blank House file", "", {}, "no-file"],
    ["a link that isn't Drive's", "https://example.com/house.svg", {}, "bad-link"],
    ["an unshared file", FILE_ID, { "fields=size": json({ error: { status: "PERMISSION_DENIED" } }, 403) }, "not-shared"],
    ["a missing file", FILE_ID, { "fields=size": json({ error: { status: "NOT_FOUND" } }, 404) }, "not-shared"],
    ["a file that's too big", FILE_ID, { "fields=size": json({ size: String(HOUSE_FILE_MAX_BYTES + 1), mimeType: "image/svg+xml" }) }, "too-big"],
    ["a PNG", FILE_ID, { "fields=size": json({ size: "100", mimeType: "image/png" }) }, "not-svg"],
    [
      "a file bigger than Drive said",
      FILE_ID,
      { "fields=size": json({ mimeType: "image/svg+xml" }), "alt=media": () => new Response("x".repeat(HOUSE_FILE_MAX_BYTES + 1)) },
      "too-big",
    ],
  ])("notes %s as a problem, and still reads the Sheet", async (_name, file, more, problem) => {
    const { read } = reader({ "values:batchGet": values("personalised", file), ...more });
    const b = await read();
    expect(b.house).toEqual({ problem });
    expect(b.board.length).toBeGreaterThan(5);
  });

  it("fails the whole read when Google may come back, so the last good copy is kept", async () => {
    await expect(reader({ "values:batchGet": json({ error: { status: "UNAVAILABLE" } }, 503) }).read()).rejects.toThrow("503");
    await expect(reader({ "fields=sheets": json({ error: { status: "UNAVAILABLE" } }, 503) }).read()).rejects.toThrow("503");
    await expect(
      reader({ "values:batchGet": values("personalised", FILE_ID), "fields=size": json({ error: { status: "RESOURCE_EXHAUSTED" } }, 429) }).read(),
    ).rejects.toThrow("429");
  });

  it("takes a Drive file ID from a link or bare, and nothing else", () => {
    expect(driveFileId(`https://drive.google.com/file/d/${FILE_ID}/view`)).toBe(FILE_ID);
    expect(driveFileId(`https://drive.google.com/open?id=${FILE_ID}`)).toBe(FILE_ID);
    expect(driveFileId(`  ${FILE_ID} `)).toBe(FILE_ID);
    expect(driveFileId("https://evil.example/d/" + FILE_ID)).toBeNull();
    expect(driveFileId("short")).toBeNull();
    expect(driveFileId(42)).toBeNull();
  });
});

describe("keeping the Sheet's last good copy", () => {
  it("logs under settings., not rules., so the two are told apart", async () => {
    const { GoogleDocRulesSource } = await import("../src/integrations/googleDocRules.js");
    const { memoryLogger } = await import("../src/log.js");
    const log = memoryLogger();
    let fail = false;
    const src = new GoogleDocRulesSource({
      docId: "SHEET",
      logPrefix: "settings",
      fetchText: async () => {
        if (fail) throw new Error("down");
        return JSON.stringify(bundle());
      },
      log,
    });
    expect((await src.read()).fromFallback).toBe(false);
    fail = true;
    const again = await src.read();
    expect(again.fromFallback).toBe(true);
    expect(JSON.parse(again.text).board).toEqual(BOARD);
    expect(log.lines.map((l) => l.message)).toEqual(["settings.read", "settings.using_cached_copy"]);
  });
});

describe("the first read of the Sheet, with no copy yet", () => {
  it("keeps an answer that comes too late, so the next read has it without asking Google again", async () => {
    const { GoogleDocRulesSource } = await import("../src/integrations/googleDocRules.js");
    const { memoryLogger } = await import("../src/log.js");
    const log = memoryLogger();
    let calls = 0;
    let saved: string | null = null;
    const src = new GoogleDocRulesSource({
      docId: "SHEET",
      logPrefix: "settings",
      readTimeoutMs: 20,
      fetchText: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 60));
        return JSON.stringify(bundle());
      },
      store: { load: async () => null, save: async (c) => void (saved = c.text) },
      log,
    });
    expect((await src.read({ preferCopy: true })).text).toBe("");
    await new Promise((r) => setTimeout(r, 100));
    const next = await src.read({ preferCopy: true });
    expect(JSON.parse(next.text).board).toEqual(BOARD);
    expect(saved).toBe(next.text);
    expect(log.lines.map((l) => l.message)).toContain("settings.refreshed");
    // The second read used the kept answer and refreshed in the background: one more call at most.
    expect(calls).toBeLessThanOrEqual(2);
  });
});
