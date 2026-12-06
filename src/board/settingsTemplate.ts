import { DEFAULT_SETTINGS, PALETTES, PERSON_COLOURS, SCHEMES } from "./settings.js";
import { type SettingKey, TITLES } from "./settingsSheet.js";

/**
 * The settings Sheet's template, built from the same labels, choices and
 * defaults the board reads it with (settingsSheet.ts), so the two can't drift.
 * `npm run make-settings-sheet` sends `templateSpreadsheet()` to the Sheets
 * API to make a new Sheet; docs/settings-sheet.md says how to make one by
 * hand. A test reads `templateValues()` back through parseSettingsBundle and
 * expects the defaults with no problems.
 */

export const TEMPLATE_TITLE = "Family Board settings";

type Check =
  | { list: readonly string[] }
  | { time: true }
  | { between: [number, number] }
  | { formula: (cell: string) => string; strict?: boolean };

interface BoardRow {
  key: SettingKey;
  /** The default, as typed into the cell: a time as "HH:MM", a number, or text. "" leaves it blank. */
  value: string | number;
  help: string;
  check: Check;
  /** Keep what's typed as text (a Drive file ID could look like a number). */
  text?: boolean;
}

const time = (hhmm: string) => {
  const [h = 0, m = 0] = hhmm.split(":").map(Number);
  return (h * 60 + m) / 1440;
};

/** The Board tab's rows, in order. Every setting the board reads has one (a test checks). */
export const BOARD_ROWS: readonly BoardRow[] = [
  { key: "palette", value: DEFAULT_SETTINGS.palette, help: "The colours of the band at the top of the board.", check: { list: Object.keys(PALETTES) } },
  {
    key: "house",
    value: "default",
    help: "The drawing in the header: default, off, or personalised (your own drawing, linked below). See the Houses tab.",
    check: { list: ["default", "off", "personalised"] },
  },
  {
    key: "houseFile",
    value: "",
    help: "Only for personalised: a link to your house drawing in Google Drive, shared with the board's service account.",
    check: { formula: (c) => `=OR(${c}="",REGEXMATCH(${c},"^(https://(drive|docs)\\.google\\.com/.+|[A-Za-z0-9_-]{20,})$"))` },
    text: true,
  },
  { key: "scheme", value: DEFAULT_SETTINGS.scheme, help: "night: dark all day. day: light all day. auto: dark between Dim from and Dim until.", check: { list: SCHEMES } },
  { key: "dimFrom", value: DEFAULT_SETTINGS.dimFrom, help: "When the header's night touches (the owl, quieter moments) start.", check: { time: true } },
  { key: "dimUntil", value: DEFAULT_SETTINGS.dimUntil, help: "When they stop.", check: { time: true } },
  { key: "eveningCheck", value: DEFAULT_SETTINGS.eveningCheck, help: "After this, tomorrow's unfinished prep goes on the attention strip.", check: { time: true } },
  { key: "bedtime", value: DEFAULT_SETTINGS.bedtime, help: "After this, tomorrow's unfinished prep turns red.", check: { time: true } },
  { key: "staleDays", value: DEFAULT_SETTINGS.staleDays, help: "Unsorted items older than this go on the attention strip.", check: { between: [1, 30] } },
  { key: "snow", value: DEFAULT_SETTINGS.snow ? "on" : "off", help: "Snow now and then in the header, 1 December to 6 January.", check: { list: ["on", "off"] } },
  { key: "boardName", value: DEFAULT_SETTINGS.boardName, help: "Shown on the sign-in page and the browser tab.", check: { formula: (c) => `=LEN(${c})<=40` } },
];

export const PEOPLE_HEADER = ["Name", "Colour", "Birthday"] as const;
/** Rows on the People tab with a colour dropdown and a date check, below the header. */
export const PEOPLE_ROWS = 30;
export const TRUSTED_HEADER = ["Address or domain", "Who it's about"] as const;
export const TRUSTED_ROWS = 199;
export const HOUSES_ROWS: readonly [string, string][] = [
  ["default", "The board's own house drawing. The moments (smoke, robin, owl, snow, birthday bunting and more) all appear on it."],
  ["off", "No drawing in the header, and no moments."],
  [
    "personalised",
    "Your own drawing: an SVG file of at most 100 KB, in one colour, in your Google Drive. Share it with the board's service account as a viewer, and paste its link into House file on the Board tab. Moments appear only where the drawing marks a place for them. If the file can't be used, the board shows the default house and says why on its screen page.",
  ],
];

/** The cell's value as the Sheets API returns it unformatted: a time as a fraction of a day. */
function cellValue(row: BoardRow): string | number {
  return "time" in row.check && typeof row.value === "string" ? time(row.value) : row.value;
}

/** The tabs' values as googleSettingsSheet.ts reads them (UNFORMATTED_VALUE), for the round-trip test. */
export function templateValues(): { board: unknown[][]; people: unknown[][]; trusted: unknown[][] } {
  return {
    board: [["Setting", "Value", "What it does"], ...BOARD_ROWS.map((r) => [TITLES[r.key], cellValue(r), r.help])],
    people: [[...PEOPLE_HEADER]],
    trusted: [[...TRUSTED_HEADER]],
  };
}

// ---- The Sheets API request (spreadsheets.create) ----

interface CellData {
  userEnteredValue?: { stringValue: string } | { numberValue: number };
  userEnteredFormat?: Record<string, unknown>;
  dataValidation?: Record<string, unknown>;
}

const SHEET_IDS = { board: 1, people: 2, trusted: 3, houses: 4 } as const;

function text(v: string, format?: Record<string, unknown>): CellData {
  return { userEnteredValue: { stringValue: v }, ...(format ? { userEnteredFormat: format } : {}) };
}
const bold = (v: string): CellData => text(v, { textFormat: { bold: true } });
const wrap = { wrapStrategy: "WRAP", verticalAlignment: "TOP" };

function validation(check: Check, cell: string): Record<string, unknown> {
  const rule = (type: string, values: string[], strict = true) => ({
    condition: { type, values: values.map((v) => ({ userEnteredValue: v })) },
    strict,
    showCustomUi: type === "ONE_OF_LIST",
  });
  if ("list" in check) return rule("ONE_OF_LIST", [...check.list]);
  if ("time" in check) return rule("CUSTOM_FORMULA", [`=AND(ISNUMBER(${cell}),${cell}<1)`]);
  if ("between" in check) return rule("NUMBER_BETWEEN", check.between.map(String));
  return rule("CUSTOM_FORMULA", [check.formula(cell)], check.strict ?? true);
}

function boardCell(row: BoardRow, cell: string): CellData {
  const out: CellData = { dataValidation: validation(row.check, cell) };
  if ("time" in row.check) out.userEnteredFormat = { numberFormat: { type: "TIME", pattern: "hh:mm" } };
  else if (row.text) out.userEnteredFormat = { numberFormat: { type: "TEXT" } };
  const v = cellValue(row);
  if (v !== "") out.userEnteredValue = typeof v === "number" ? { numberValue: v } : { stringValue: v };
  return out;
}

const header = (cells: readonly string[]) => ({ values: cells.map(bold) });
const widths = (px: number[]) => px.map((pixelSize) => ({ pixelSize }));
const tab = (id: number, title: string, rowCount: number, columnCount: number) => ({
  sheetId: id,
  title,
  gridProperties: { rowCount, columnCount, frozenRowCount: 1 },
});
const warnOnly = (description: string, range: Record<string, number>) => ({ description, warningOnly: true, range });

/** The whole Sheet, as the body of one spreadsheets.create call. */
export function templateSpreadsheet(title = TEMPLATE_TITLE): Record<string, unknown> {
  const board = SHEET_IDS.board;
  const boardRows = BOARD_ROWS.map((r, i) => ({
    values: [text(TITLES[r.key]), boardCell(r, `B${i + 2}`), text(r.help, wrap)],
  }));
  const people = Array.from({ length: PEOPLE_ROWS }, () => ({
    values: [
      {},
      { dataValidation: validation({ list: Object.keys(PERSON_COLOURS) }, "") },
      {
        dataValidation: { condition: { type: "DATE_IS_VALID" }, strict: true },
        userEnteredFormat: { numberFormat: { type: "DATE", pattern: "d mmmm" } },
      },
    ],
  }));
  const trusted = Array.from({ length: TRUSTED_ROWS }, (_, i) => ({
    values: [
      {
        // A warning only: the board checks every row again and lists any it skips on /board/screen.
        dataValidation: validation(
          {
            formula: (c) => `=OR(${c}="",REGEXMATCH(LOWER(TRIM(${c})),"^([^@\\s]+@)?[a-z0-9-]+(\\.[a-z0-9-]+)+$"))`,
            strict: false,
          },
          `A${i + 2}`,
        ),
      },
    ],
  }));

  return {
    properties: { title, locale: "en_GB", timeZone: "Europe/London" },
    sheets: [
      {
        properties: tab(board, "Board", BOARD_ROWS.length + 1, 3),
        data: [{ startRow: 0, startColumn: 0, rowData: [header(["Setting", "Value", "What it does"]), ...boardRows], columnMetadata: widths([260, 140, 480]) }],
        protectedRanges: [
          warnOnly("Setting names: the board finds settings by these", { sheetId: board, startColumnIndex: 0, endColumnIndex: 1 }),
          warnOnly("Help text", { sheetId: board, startColumnIndex: 2, endColumnIndex: 3 }),
        ],
      },
      {
        properties: tab(SHEET_IDS.people, "People", PEOPLE_ROWS + 1, 3),
        data: [{ startRow: 0, startColumn: 0, rowData: [header(PEOPLE_HEADER), ...people], columnMetadata: widths([160, 160, 160]) }],
      },
      {
        properties: tab(SHEET_IDS.trusted, "Trusted senders", TRUSTED_ROWS + 1, 2),
        data: [{ startRow: 0, startColumn: 0, rowData: [header(TRUSTED_HEADER), ...trusted], columnMetadata: widths([260, 200]) }],
        protectedRanges: [warnOnly("Header: the board skips this row", { sheetId: SHEET_IDS.trusted, startRowIndex: 0, endRowIndex: 1 })],
      },
      {
        properties: tab(SHEET_IDS.houses, "Houses", HOUSES_ROWS.length + 1, 2),
        data: [
          {
            startRow: 0,
            startColumn: 0,
            rowData: [header(["Choice", "What it means"]), ...HOUSES_ROWS.map(([a, b]) => ({ values: [text(a, wrap), text(b, wrap)] }))],
            columnMetadata: widths([140, 560]),
          },
        ],
        protectedRanges: [warnOnly("For reference only", { sheetId: SHEET_IDS.houses })],
      },
    ],
  };
}
