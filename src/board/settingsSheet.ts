import { z } from "zod";
import { DEFAULT_HOUSE, houseLook } from "./house.js";
import { type Birthday, type BoardSettings, type ColourName, DEFAULT_SETTINGS, PALETTES, type PaletteName, parseDayMonth, PERSON_COLOURS, type Scheme, SCHEMES } from "./settings.js";
import { cleanSvg, HOUSE_FILE_MAX_BYTES, SvgRejected } from "./svgClean.js";

/**
 * The board settings from the family's settings Sheet (#231).
 *
 * The Sheet is the family's own: its dropdowns and date and time cells keep
 * most mistakes out, but anyone can remove those, so every value is checked
 * again here. A value that's missing or can't be read falls back to its
 * default for that setting only, and says why in `problems`, which
 * /board/screen shows. Rows are found by their label, so their order and any
 * blank rows don't matter.
 *
 * The Sheet's values, the people's names and the house file are family data:
 * `problems` is for the screen page, and logs name only the setting.
 */

/** What googleSettingsSheet.ts reads: the two tabs' rows, as the Sheets API gives them, and the house file if there is one. */
export const SettingsBundleSchema = z.object({
  board: z.array(z.array(z.unknown())).default([]),
  people: z.array(z.array(z.unknown())).default([]),
  /** The Trusted senders tab's rows (#237), or null if the Sheet has no such tab (then the rules Doc's list is used). */
  trusted: z.array(z.array(z.unknown())).nullable().default(null),
  house: z.union([z.object({ svg: z.string() }), z.object({ problem: z.enum(["no-file", "bad-link", "not-shared", "too-big", "not-svg"]) }), z.null()]).default(null),
});
export type SettingsBundle = z.infer<typeof SettingsBundleSchema>;
export type HouseFileProblem = Extract<SettingsBundle["house"], { problem: string }>["problem"];

export interface SettingProblem {
  /** The setting's label, as the Sheet writes it. Safe to log. */
  setting: string;
  /** For the screen page. May contain the family's own words (a name), so never logged. */
  message: string;
}

/** A label, lower-cased with only its letters and digits: "Needs sorting is stale after (days)" -> "needssortingisstaleafterdays". */
export function labelKey(label: unknown): string {
  return typeof label === "string" ? label.toLowerCase().replace(/[^a-z0-9]/g, "") : "";
}

const LABELS = {
  palette: ["headercolours", "headercolors", "headercolour", "headercolor"],
  house: ["house"],
  houseFile: ["housefile"],
  scheme: ["colours", "colors", "colourscheme", "colorscheme"],
  dimFrom: ["dimfrom"],
  dimUntil: ["dimuntil"],
  eveningCheck: ["eveningcheck"],
  bedtime: ["bedtime"],
  staleDays: ["needssortingisstaleafterdays", "needssortingisstaleafter"],
  snow: ["snow"],
  boardName: ["boardname"],
} as const;
export type SettingKey = keyof typeof LABELS;
type Key = SettingKey;
/** Each setting's label as the template writes it (settingsTemplate.ts builds the template from these). */
export const TITLES: Record<Key, string> = {
  palette: "Header colours",
  house: "House",
  houseFile: "House file",
  scheme: "Colours",
  dimFrom: "Dim from",
  dimUntil: "Dim until",
  eveningCheck: "Evening check",
  bedtime: "Bedtime",
  staleDays: "Needs sorting is stale after (days)",
  snow: "Snow",
  boardName: "Board name",
};

/** The Board tab's rows, by setting. The first row with a label wins. */
export function boardValues(rows: unknown[][]): Partial<Record<Key, unknown>> {
  const out: Partial<Record<Key, unknown>> = {};
  for (const row of rows) {
    const key = labelKey(row[0]);
    for (const [name, labels] of Object.entries(LABELS) as [Key, readonly string[]][]) {
      if (labels.includes(key) && !(name in out)) out[name] = row[1];
    }
  }
  return out;
}

const blank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");
const word = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");

/** A time cell (a fraction of a day) or text like "21:30", "9.30" or "9pm", as "HH:MM". */
export function sheetTime(v: unknown): string | null {
  let minutes: number;
  if (typeof v === "number") {
    if (!(v >= 0 && v < 1)) return null;
    minutes = Math.round(v * 1440) % 1440;
  } else if (typeof v === "string") {
    const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/i.exec(v.trim());
    if (!m || (!m[2] && !m[3])) return null;
    let h = Number(m[1]);
    const min = Number(m[2] ?? 0);
    if (m[3]) {
      if (h < 1 || h > 12) return null;
      h = (h % 12) + (m[3].toLowerCase() === "pm" ? 12 : 0);
    }
    if (h > 23 || min > 59) return null;
    minutes = h * 60 + min;
  } else return null;
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** A date cell (days since 30 Dec 1899) or text like "18 September", as a day and month. The year is ignored. */
export function sheetDayMonth(v: unknown): { month: number; day: number } | null {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v < 1 || v > 2958465) return null;
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86_400_000);
    return { month: d.getUTCMonth() + 1, day: d.getUTCDate() };
  }
  return typeof v === "string" ? parseDayMonth(v) : null;
}

const HOUSE_PROBLEMS: Record<HouseFileProblem | "unreadable" | "no-shapes", string> = {
  "no-file": "House file is blank, so the board shows the default house.",
  "bad-link": "House file isn't a Google Drive link, so the board shows the default house.",
  "not-shared": "The house file couldn't be opened: it may not be shared with the board's service account. Showing the default house.",
  "too-big": `The house file is too big (the most is ${HOUSE_FILE_MAX_BYTES / 1024} KB). Showing the default house.`,
  "not-svg": "The house file isn't an SVG drawing with a viewBox. Showing the default house.",
  unreadable: "The house file couldn't be read safely as a drawing. Showing the default house.",
  "no-shapes": "The house file has nothing the board can draw. Showing the default house.",
};

export function parseSettingsBundle(bundle: SettingsBundle): { settings: BoardSettings; problems: SettingProblem[] } {
  const settings: BoardSettings = { ...DEFAULT_SETTINGS, colours: {}, names: [], birthdays: [] };
  const problems: SettingProblem[] = [];
  const values = boardValues(bundle.board);
  const fallback = (key: Key, why: string, used: string) => problems.push({ setting: TITLES[key], message: `${TITLES[key]}: ${why}, using ${used}.` });
  const missing = (key: Key, used: string) => fallback(key, blank(values[key]) ? "blank" : "couldn't read it", used);

  const palette = word(values.palette);
  if (palette in PALETTES) settings.palette = palette as PaletteName;
  else missing("palette", DEFAULT_SETTINGS.palette);

  const scheme = word(values.scheme);
  if ((SCHEMES as readonly string[]).includes(scheme)) settings.scheme = scheme as Scheme;
  else missing("scheme", DEFAULT_SETTINGS.scheme);

  for (const key of ["dimFrom", "dimUntil", "eveningCheck", "bedtime"] as const) {
    const t = sheetTime(values[key]);
    if (t) settings[key] = t;
    else missing(key, DEFAULT_SETTINGS[key]);
  }

  const stale = typeof values.staleDays === "string" ? Number(values.staleDays.trim()) : values.staleDays;
  if (typeof stale === "number" && Number.isInteger(stale) && stale >= 1 && stale <= 30) settings.staleDays = stale;
  else missing("staleDays", `${DEFAULT_SETTINGS.staleDays} days`);

  const snow = word(values.snow);
  if (snow === "on" || snow === "off") settings.snow = snow === "on";
  else missing("snow", "on");

  if (!blank(values.boardName)) {
    // Shown as text (escaped by the page), so only control characters need to go.
    const name = String(values.boardName).replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (name && name.length <= 40) settings.boardName = name;
    else fallback("boardName", "longer than 40 characters", `"${DEFAULT_SETTINGS.boardName}"`);
  }

  const house = word(values.house);
  if (house === "off") settings.house = null;
  else if (house === "personalised" || house === "personalized") {
    const file = bundle.house;
    if (file && "svg" in file) {
      try {
        settings.house = houseLook(cleanSvg(file.svg));
      } catch (err) {
        settings.house = DEFAULT_HOUSE;
        const reason = err instanceof SvgRejected ? err.reason : "unreadable";
        problems.push({ setting: TITLES.houseFile, message: HOUSE_PROBLEMS[reason] });
      }
    } else {
      problems.push({ setting: TITLES.houseFile, message: HOUSE_PROBLEMS[file?.problem ?? "no-file"] });
    }
  } else if (house !== "default") missing("house", "the default house");

  readPeople(bundle.people, settings, problems);
  problems.push(...readTrustedSenders(bundle.trusted).problems);
  return { settings, problems };
}

/** The People tab: Name, Colour, Birthday. The header row and blank rows are skipped. */
function readPeople(rows: unknown[][], settings: BoardSettings, problems: SettingProblem[]): void {
  const birthdays: Birthday[] = [];
  for (const row of rows) {
    const [nameCell, colourCell, birthdayCell] = row;
    if (blank(nameCell) || labelKey(nameCell) === "name") continue;
    const name = String(nameCell).trim();
    if (!/^[\p{L}][\p{L}' -]{0,30}$/u.test(name)) {
      problems.push({ setting: "People", message: `People: "${name.slice(0, 40)}" isn't a name the board can use (letters, spaces, hyphens and apostrophes, up to 31).` });
      continue;
    }
    const lower = name.toLowerCase();
    if (settings.names.some((n) => n.toLowerCase() === lower)) continue;
    settings.names.push(name);
    const colour = word(colourCell);
    if (colour in PERSON_COLOURS) settings.colours[lower] = colour as ColourName;
    else if (!blank(colourCell)) problems.push({ setting: "People", message: `People: ${name}'s colour isn't one of the board's, so it picks one.` });
    if (!blank(birthdayCell)) {
      const date = sheetDayMonth(birthdayCell);
      if (date) birthdays.push({ name: lower, ...date });
      else problems.push({ setting: "People", message: `People: couldn't read ${name}'s birthday.` });
    }
  }
  settings.birthdays = birthdays;
}

/** People names the rules Doc never mentions: probably spelt differently there. For the screen page only. */
export function namesNotInRules(names: string[], rulesText: string): string[] {
  const text = rulesText.toLowerCase();
  if (!text.trim()) return [];
  return names.filter((n) => !new RegExp(`(^|[^\\p{L}])${n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}])`, "u").test(text));
}

/** One usable row of the Trusted senders tab: a full address, or a domain that trusts everyone at it. */
export type TrustedSender = { address: string } | { domain: string };

const TRUSTED = "Trusted senders";
const ADDRESS = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@([a-z0-9-]+\.)+[a-z0-9-]+$/;
const DOMAIN = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;

/**
 * The Trusted senders tab (#237): one address or domain per row in column A
 * ("Who it's about", column B, is for people only). The header row and blank
 * rows are skipped, and so is a row the service can't use, such as
 * "@school.example" or a bare name, which `problems` lists for the screen
 * page. Null rows (no tab) give null `senders`: the rules Doc decides then,
 * and the screen page says so. An empty tab trusts nobody.
 */
export function readTrustedSenders(rows: unknown[][] | null): { senders: TrustedSender[] | null; problems: SettingProblem[] } {
  if (rows === null) {
    return {
      senders: null,
      problems: [{ setting: TRUSTED, message: "There's no Trusted senders tab, so the email job still trusts the senders written in the rules Doc. Add the tab to move the list here." }],
    };
  }
  const senders: TrustedSender[] = [];
  const problems: SettingProblem[] = [];
  for (const row of rows) {
    const cell = row[0];
    if (blank(cell)) continue;
    const key = labelKey(cell);
    if (key === "addressordomain" || key === "address" || key === "domain") continue;
    const value = String(cell).trim().toLowerCase();
    if (ADDRESS.test(value)) senders.push({ address: value });
    else if (DOMAIN.test(value)) senders.push({ domain: value });
    else {
      problems.push({
        setting: TRUSTED,
        message: `Trusted senders: "${String(cell).trim().slice(0, 60)}" isn't an email address or a domain (like office@school.example or school.example), so it's skipped.`,
      });
    }
  }
  return { senders, problems };
}

/**
 * Whether the tab trusts this sender: a full address matches exactly, ignoring
 * capitals; a domain matches that domain only, not its subdomains.
 */
export function trustedByList(address: string, senders: TrustedSender[]): boolean {
  const addr = address.trim().toLowerCase();
  const at = addr.lastIndexOf("@");
  if (at < 1) return false;
  const domain = addr.slice(at + 1);
  return senders.some((s) => ("address" in s ? s.address === addr : s.domain === domain));
}
