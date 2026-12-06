import { raw } from "hono/html";
import { describe, expect, it } from "vitest";
import { MOMENTS_CSS } from "../src/board/moments.js";
import { touchesFor, inSnowSeason, inTreeSeason } from "../src/board/seasonal.js";
import { DEFAULT_SETTINGS, parseBoardSettings, parseDayMonth, resetSettingsWarnings } from "../src/board/settings.js";
import { Shell } from "../src/board/view.js";
import { memoryLogger } from "../src/log.js";

/** The header's seasonal and birthday touches (#41): rules Doc lines and dates. Names here are made up. */

describe("birthdays and snow in the rules Doc", () => {
  it("reads a day and month in the ways people write them", () => {
    expect(parseDayMonth("18 September")).toEqual({ month: 9, day: 18 });
    expect(parseDayMonth("3 Sep")).toEqual({ month: 9, day: 3 });
    expect(parseDayMonth("3rd Sept")).toEqual({ month: 9, day: 3 });
    expect(parseDayMonth("21st dec.")).toEqual({ month: 12, day: 21 });
    expect(parseDayMonth("18/9")).toEqual({ month: 9, day: 18 });
    expect(parseDayMonth("29 February")).toEqual({ month: 2, day: 29 });
  });

  it("refuses dates that don't exist or don't read as one", () => {
    for (const bad of ["31 April", "30 Feb", "0 May", "18/13", "18 Septembr", "Sepx 3", "soon", "18"]) expect(parseDayMonth(bad), bad).toBeNull();
  });

  it("collects every birthday line, and logs only how many it couldn't read, never the names", () => {
    resetSettingsWarnings();
    const log = memoryLogger();
    const settings = parseBoardSettings(
      ["Board settings", "- Birthday for Sam: 18 September", "Birthday for Alex Day: 3/9", "Birthday for Robin: someday", "Birthday for Jo: 31 April"].join("\n"),
      log,
    );
    expect(settings.birthdays).toEqual([
      { name: "sam", month: 9, day: 18 },
      { name: "alex day", month: 9, day: 3 },
    ]);
    const warning = log.lines.find((l) => l.message === "board.setting_unreadable");
    expect(warning?.fields).toEqual({ setting: "birthday", count: 2 });
    expect(JSON.stringify(log.lines)).not.toMatch(/robin|jo\b|someday/i);
  });

  it("has snow on unless the Doc says off, and no birthdays, by default", () => {
    expect(DEFAULT_SETTINGS.snow).toBe(true);
    expect(DEFAULT_SETTINGS.birthdays).toEqual([]);
    expect(parseBoardSettings("Snow: off").snow).toBe(false);
    expect(parseBoardSettings("- snow: ON").snow).toBe(true);
    expect(parseBoardSettings("Snow: maybe").snow).toBe(true);
  });
});

describe("which touches a day gets", () => {
  const settings = { ...DEFAULT_SETTINGS, birthdays: [{ name: "sam", month: 9, day: 18 }, { name: "leap", month: 2, day: 29 }] };

  it("snows from 1 December to 6 January", () => {
    expect(inSnowSeason(11, 30)).toBe(false);
    expect(inSnowSeason(12, 1)).toBe(true);
    expect(inSnowSeason(12, 31)).toBe(true);
    expect(inSnowSeason(1, 6)).toBe(true);
    expect(inSnowSeason(1, 7)).toBe(false);
    expect(touchesFor("2026-12-01", settings).snow).toBe(true);
    expect(touchesFor("2026-12-01", { ...settings, snow: false }).snow).toBe(false);
  });

  it("puts up the tree from 8 December to 6 January, whatever the Doc says about snow", () => {
    expect(inTreeSeason(12, 7)).toBe(false);
    expect(inTreeSeason(12, 8)).toBe(true);
    expect(inTreeSeason(12, 31)).toBe(true);
    expect(inTreeSeason(1, 6)).toBe(true);
    expect(inTreeSeason(1, 7)).toBe(false);
    expect(inTreeSeason(11, 30)).toBe(false);
    expect(touchesFor("2026-12-08", { ...settings, snow: false }).tree).toBe(true);
    expect(touchesFor("2026-12-07", settings).tree).toBe(false);
  });

  it("has a birthday on the day only, and keeps a 29 February birthday on the 28th in other years", () => {
    expect(touchesFor("2026-09-18", settings).birthday).toBe(true);
    expect(touchesFor("2026-09-17", settings).birthday).toBe(false);
    expect(touchesFor("2027-02-28", settings).birthday).toBe(true);
    expect(touchesFor("2028-02-28", settings).birthday).toBe(false);
    expect(touchesFor("2028-02-29", settings).birthday).toBe(true);
  });
});

describe("the touches in the header", () => {
  const render = (date: string, settings = DEFAULT_SETTINGS, night = false) =>
    String(
      Shell({ title: "x", tab: "home", nonce: "n", csrf: "c", screen: "K", night, nightColours: true, settings, time: "10:00", date, dayName: "Day", attention: [], unavailable: [], children: raw("") }),
    );
  const birthday = { ...DEFAULT_SETTINGS, birthdays: [{ name: "sam", month: 9, day: 18 }] };

  it("puts up bunting and balloons, still, on a birthday, and marks the frame for the balloons moment", () => {
    const html = render("2026-09-18", birthday);
    expect(html).toContain('data-birthday="1"');
    expect(html).toContain('<svg class="bunting"');
    expect(html).toContain('<svg class="balloons"');
    // Still: neither is hidden like the moments, and neither animates without the moment class.
    expect(html).not.toMatch(/class="mo (bunting|balloons)/);
    expect(MOMENTS_CSS).toMatch(/\.house\.m-balloons \.balloons \{ animation:/);
  });

  it("has neither on other days", () => {
    const html = render("2026-09-19", birthday);
    expect(html).toContain('data-birthday="0"');
    expect(html).not.toContain('<svg class="bunting"');
    expect(html).not.toContain('<svg class="balloons"');
  });

  it("brings the snowflakes in the season only, hidden until the snow moment", () => {
    const december = render("2026-12-05");
    expect(december).toContain('data-snow="1"');
    expect(december.match(/class="mo flake f\d+"/g)).toHaveLength(14);
    const november = render("2026-11-30");
    expect(november).toContain('data-snow="0"');
    expect(november).not.toContain('class="mo flake');
    expect(render("2026-12-05", { ...DEFAULT_SETTINGS, snow: false })).not.toContain('class="mo flake');
  });

  it("stands the tree in the courtyard, still, in its season only, day and night", () => {
    for (const night of [false, true]) {
      const html = render("2026-12-08", DEFAULT_SETTINGS, night);
      expect(html).toContain('<svg class="tree"');
      expect(html).not.toMatch(/class="mo tree/);
    }
    expect(render("2026-12-07")).not.toContain('<svg class="tree"');
    expect(render("2027-01-07")).not.toContain('<svg class="tree"');
    expect(MOMENTS_CSS).not.toMatch(/\.tree[^{]*\{[^}]*animation/);
  });

  it("keeps the birthday touches, the tree and the snow at night, dimmer", () => {
    expect(render("2026-09-18", birthday, true)).toContain('<svg class="bunting"');
    expect(render("2026-12-18", DEFAULT_SETTINGS, true)).toContain('class="mo flake f1"');
    expect(MOMENTS_CSS).toContain(
      '.house[data-night="1"] .smoke, .house[data-night="1"] .owl, .house[data-night="1"] .snowfall, .house[data-night="1"] .tree, .house[data-night="1"] .bunting, .house[data-night="1"] .balloons { opacity: 0.6; }',
    );
  });
});
