import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, PALETTES, PERSON_COLOURS, SCHEMES } from "../src/board/settings.js";
import { parseSettingsBundle, TITLES } from "../src/board/settingsSheet.js";
import { BOARD_ROWS, HOUSES_ROWS, PEOPLE_HEADER, TRUSTED_HEADER, templateSpreadsheet, templateValues } from "../src/board/settingsTemplate.js";

type Condition = { type: string; values?: { userEnteredValue: string }[] };
type Cell = { userEnteredValue?: { stringValue?: string; numberValue?: number }; dataValidation?: { condition: Condition; strict: boolean } };
type Sheet = {
  properties: { title: string; sheetId: number };
  data: { rowData: { values: Cell[] }[] }[];
  protectedRanges?: { description: string; warningOnly: boolean; range: Record<string, number> }[];
};

function at<T>(list: readonly T[] | undefined, i: number): T {
  const v = list?.[i];
  if (v === undefined) throw new Error(`nothing at ${i}`);
  return v;
}
const sheets = () => (templateSpreadsheet() as { sheets: Sheet[] }).sheets;
function rows(title: string): { values: Cell[] }[] {
  const sheet = sheets().find((s) => s.properties.title === title);
  return at(sheet?.data, 0).rowData;
}
const cell = (title: string, row: number, col: number) => at(at(rows(title), row).values, col);
function check(c: Cell): { condition: Condition; strict: boolean } {
  if (!c.dataValidation) throw new Error("no check on this cell");
  return c.dataValidation;
}
const choices = (c: Cell) => (check(c).condition.values ?? []).map((v) => v.userEnteredValue);
const formula = (c: Cell) => at(check(c).condition.values, 0).userEnteredValue;

describe("the settings Sheet template", () => {
  it("has one Board row for every setting the board reads", () => {
    expect(BOARD_ROWS.map((r) => r.key).sort()).toEqual(Object.keys(TITLES).sort());
  });

  it("reads back as the board's defaults, with no problems", () => {
    const { settings, problems } = parseSettingsBundle({ ...templateValues(), house: null });
    expect(problems).toEqual([]);
    expect(settings).toEqual(DEFAULT_SETTINGS);
  });

  it("offers exactly the board's choices in its dropdowns", () => {
    const list = (key: string) => choices(cell("Board", BOARD_ROWS.findIndex((r) => r.key === key) + 1, 1));
    expect(list("palette")).toEqual(Object.keys(PALETTES));
    expect(list("scheme")).toEqual([...SCHEMES]);
    expect(list("house")).toEqual(["default", "off", "personalised"]);
    expect(list("snow")).toEqual(["on", "off"]);
    expect(choices(cell("People", 1, 1))).toEqual(Object.keys(PERSON_COLOURS));
  });

  it("points each Board check at its own row, and refuses a wrong value", () => {
    rows("Board")
      .slice(1)
      .forEach((row, i) => {
        const c = at(row.values, 1);
        if (check(c).condition.type === "CUSTOM_FORMULA") expect(formula(c)).toContain(`B${i + 2}`);
        expect(check(c).strict).toBe(true);
      });
  });

  it("only warns on a Trusted senders row, and leaves the tab empty", () => {
    const all = rows("Trusted senders");
    expect(at(all, 0).values.map((c) => c.userEnteredValue?.stringValue)).toEqual([...TRUSTED_HEADER]);
    for (const row of all.slice(1)) {
      expect(check(at(row.values, 0)).strict).toBe(false);
      expect(at(row.values, 0).userEnteredValue).toBeUndefined();
    }
    expect(formula(cell("Trusted senders", 1, 0))).toContain("A2");
  });

  it("protects the labels, help text, Trusted senders header and Houses tab with a warning only", () => {
    const ranges = sheets().flatMap((s) => (s.protectedRanges ?? []).map((p) => ({ ...p, tab: s.properties.title, id: s.properties.sheetId })));
    expect(ranges.map((r) => r.tab)).toEqual(["Board", "Board", "Trusted senders", "Houses"]);
    for (const r of ranges) {
      expect(r.warningOnly).toBe(true);
      expect(r.range.sheetId).toBe(r.id);
    }
  });

  it("has the People header the board skips, and the title it's given", () => {
    expect(at(rows("People"), 0).values.map((c) => c.userEnteredValue?.stringValue)).toEqual([...PEOPLE_HEADER]);
    expect((templateSpreadsheet("Ours") as { properties: { title: string } }).properties.title).toBe("Ours");
  });

  it("matches docs/settings-sheet.md, which says how to make it by hand", () => {
    const doc = readFileSync(new URL("../docs/settings-sheet.md", import.meta.url), "utf8");
    for (const row of BOARD_ROWS) {
      expect(doc, TITLES[row.key]).toContain(`| ${TITLES[row.key]} |`);
      expect(doc, `${TITLES[row.key]} help`).toContain(row.help);
    }
    for (const name of [...Object.keys(PALETTES), ...SCHEMES, ...Object.keys(PERSON_COLOURS)]) expect(doc).toContain(name);
    for (const [, meaning] of HOUSES_ROWS) expect(doc).toContain(meaning);
    // Every custom formula, as typed by hand (the table escapes | as \|). On
    // Trusted senders, only A2's: Sheets moves it along for each row of the range.
    const unescaped = doc.replace(/\\\|/g, "|");
    const formulas = [...rows("Board").slice(1).map((r) => at(r.values, 1)), cell("Trusted senders", 1, 0)]
      .filter((c) => check(c).condition.type === "CUSTOM_FORMULA")
      .map(formula);
    expect(formulas).toHaveLength(7);
    for (const f of formulas) expect(unescaped, f).toContain(f);
    expect(doc).toContain("npm run make-settings-sheet");
  });
});
