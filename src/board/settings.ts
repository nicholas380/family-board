import type { Logger } from "../log.js";
import { DEFAULT_HOUSE, type HouseLook } from "./house.js";

/**
 * Board settings. With a settings Sheet (SETTINGS_SHEET_ID, #231) they come
 * from it (settingsSheet.ts), and the Doc's lines below are ignored. Without
 * one, the family tunes them in the rules Doc, one per line, for example:
 *
 *   Evening check: 18:00
 *   Bedtime: 21:00
 *   Needs sorting is stale after: 2 days
 *   Dim from: 21:30
 *   Dim until: 06:30
 *   Colour for Jo: blue
 *   Birthday for Jo: 18 September
 *   Snow: off
 *
 * A birthday is a day and a month: "18 September", "18 Sep", "18th Sep" or
 * "18/9". On that day the header has bunting and balloons. Snow (a snowfall
 * now and then in the header, 1 December to 6 January) is on unless the
 * Doc says "Snow: off".
 *
 * Every setting is optional. Anything missing or unreadable uses the default
 * below, and a WARNING names the setting (once per process, so a Doc without
 * the section doesn't fill the logs). The Doc's text is never logged.
 *
 * Names stay out of the code: a person's colour comes from the Doc if it
 * says, otherwise from a stable hash of the name.
 */

export interface BoardSettings {
  /** After this time (HH:MM), tomorrow's prep that isn't done goes on the attention strip. */
  eveningCheck: string;
  /** After this time, undone prep for tomorrow turns red. */
  bedtime: string;
  /** Needs-sorting items older than this many days go on the strip. */
  staleDays: number;
  /** The logo's night touches show between these times (wrapping past midnight). The colour scheme is `scheme`. */
  dimFrom: string;
  dimUntil: string;
  /** Lower-cased name -> colour name from PERSON_COLOURS. */
  colours: Record<string, ColourName>;
  /** The household's names as the Doc writes them (from its colour lines), for the "Who's it about?" picker. */
  names: string[];
  /** Family birthdays, for the header's bunting and balloons. */
  birthdays: Birthday[];
  /** Whether the header snows now and then in the winter season. */
  snow: boolean;
  /** The header's colours (#231). Only from the settings Sheet. */
  palette: PaletteName;
  /** The drawing in the header, or null for none (#231). Only from the settings Sheet. */
  house: HouseLook | null;
  /** night: the night colours all day. day: the day colours all day. auto: night colours in the dim window (#231). */
  scheme: Scheme;
  /** What the board calls itself on its sign-in page and in the browser's title (#231). Never the marker on items. */
  boardName: string;
}

export const SCHEMES = ["night", "day", "auto"] as const;
export type Scheme = (typeof SCHEMES)[number];

/**
 * The header's palettes (#231): the band's base colour, the accent (the house,
 * the clock) and the text on it. Fixed sets rather than free colours, so
 * nobody can pick something unreadable: each is tested for contrast by day
 * and under the night wash. green is #314836, with the gold #D2BC83 (a darker gold, #bf9f4c, is only
 * 3.9:1 on the green, so it isn't used).
 */
export const PALETTES = {
  green: { base: "#314836", accent: "#D2BC83", text: "#F4EFE2" },
  navy: { base: "#1F3A5F", accent: "#E3C98A", text: "#F4EFE2" },
  plum: { base: "#4A2545", accent: "#E8C9A0", text: "#F4EFE2" },
  slate: { base: "#37474F", accent: "#DCCDA6", text: "#F4EFE2" },
} as const;
export type PaletteName = keyof typeof PALETTES;
/** The black wash's opacity over the base at night. */
export const NIGHT_SHADE = 0.7;

export const DEFAULT_BOARD_NAME = "Family Board";

export interface Birthday {
  /** As the Doc writes it, lower-cased. Never logged. */
  name: string;
  /** 1 to 12. */
  month: number;
  day: number;
}

export const DEFAULT_SETTINGS: BoardSettings = {
  eveningCheck: "18:00",
  bedtime: "21:00",
  staleDays: 2,
  dimFrom: "21:30",
  dimUntil: "06:30",
  colours: {},
  names: [],
  birthdays: [],
  snow: true,
  palette: "green",
  house: DEFAULT_HOUSE,
  scheme: "night",
  boardName: DEFAULT_BOARD_NAME,
};

/**
 * Person colours: day and night shades. Each differs from the others in
 * lightness as well as hue, so they can be told apart without colour vision.
 */
export const PERSON_COLOURS = {
  blue: { day: "#2448B8", night: "#8EA6FF" },
  green: { day: "#2E6B4F", night: "#7CC4A0" },
  orange: { day: "#B4481B", night: "#F2A06D" },
  purple: { day: "#7B3FA0", night: "#C9A0E8" },
  teal: { day: "#0F6E78", night: "#6FD0DA" },
  red: { day: "#A3202E", night: "#FF8A95" },
  grey: { day: "#5A5F58", night: "#A9B0A6" },
} as const;
export type ColourName = keyof typeof PERSON_COLOURS;
const HASHED: ColourName[] = ["blue", "green", "orange", "purple", "teal", "red"];

/** A person's colour: from the Doc if it names one, otherwise a stable pick from their name. */
export function colourFor(name: string | null, settings: BoardSettings): ColourName {
  if (!name) return "grey";
  const key = name.trim().toLowerCase();
  const chosen = settings.colours[key];
  if (chosen) return chosen;
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return HASHED[hash % HASHED.length]!;
}

const TIME = "(\\d{1,2})[:.](\\d{2})";
const LINES = {
  eveningCheck: new RegExp(`^\\s*[-*•]?\\s*evening check\\s*:\\s*${TIME}`, "im"),
  bedtime: new RegExp(`^\\s*[-*•]?\\s*bedtime\\s*:\\s*${TIME}`, "im"),
  staleDays: /^\s*[-*•]?\s*needs sorting is stale after\s*:\s*(\d{1,2})\s*days?/im,
  dimFrom: new RegExp(`^\\s*[-*•]?\\s*dim from\\s*:\\s*${TIME}`, "im"),
  dimUntil: new RegExp(`^\\s*[-*•]?\\s*dim until\\s*:\\s*${TIME}`, "im"),
};
const BIRTHDAY_LINE = /^\s*[-*•]?\s*birthday for ([A-Za-z][A-Za-z' -]{0,30}?)\s*:\s*(.{1,30}?)\s*$/gim;
const SNOW_LINE = /^\s*[-*•]?\s*snow\s*:\s*(on|off)\s*$/im;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** The most days each month can have (29 for February, for a leap-day birthday). */
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** "18 September", "18 Sep", "18th Sept" or "18/9" as a month and day, or null. */
export function parseDayMonth(text: string): { month: number; day: number } | null {
  const named = /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\.?$/i.exec(text.trim());
  const numbered = /^(\d{1,2})\s*[/.-]\s*(\d{1,2})$/.exec(text.trim());
  let day: number;
  let month: number;
  if (named) {
    const word = named[2]!.toLowerCase();
    month = MONTHS.indexOf(word.slice(0, 3)) + 1;
    // A month's name or the start of it: "sep", "sept", "september"; not "sepx".
    const full = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"][month - 1];
    if (month === 0 || !(full!.startsWith(word) || (word === "sept" && month === 9))) return null;
    day = Number(named[1]);
  } else if (numbered) {
    day = Number(numbered[1]);
    month = Number(numbered[2]);
  } else return null;
  if (month < 1 || month > 12 || day < 1 || day > MONTH_DAYS[month - 1]!) return null;
  return { month, day };
}

const COLOUR_LINE = /^\s*[-*•]?\s*colou?r for ([A-Za-z][A-Za-z' -]{0,30}?)\s*:\s*([A-Za-z]+)\s*$/gim;

const warned = new Set<string>();

/** For tests: forget which settings have been warned about. */
export function resetSettingsWarnings(): void {
  warned.clear();
}

function time(match: RegExpExecArray | null): string | null {
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h > 23 || m > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function parseBoardSettings(rulesText: string, log?: Logger): BoardSettings {
  const settings: BoardSettings = { ...DEFAULT_SETTINGS, colours: {}, names: [], birthdays: [] };
  const missing: string[] = [];

  for (const key of ["eveningCheck", "bedtime", "dimFrom", "dimUntil"] as const) {
    const value = time(LINES[key].exec(rulesText));
    if (value) settings[key] = value;
    else missing.push(key);
  }
  const stale = LINES.staleDays.exec(rulesText);
  const days = stale ? Number(stale[1]) : NaN;
  if (days >= 1 && days <= 30) settings.staleDays = days;
  else missing.push("staleDays");

  for (const match of rulesText.matchAll(COLOUR_LINE)) {
    const colour = match[2]!.toLowerCase();
    if (colour in PERSON_COLOURS) {
      const name = match[1]!.trim();
      settings.colours[name.toLowerCase()] = colour as ColourName;
      if (!settings.names.some((n) => n.toLowerCase() === name.toLowerCase())) settings.names.push(name);
    }
  }

  let unreadable = 0;
  for (const match of rulesText.matchAll(BIRTHDAY_LINE)) {
    const date = parseDayMonth(match[2]!);
    if (date) settings.birthdays.push({ name: match[1]!.trim().toLowerCase(), ...date });
    else unreadable++;
  }
  // Names and dates are the Doc's text, so only the count is logged.
  if (unreadable && !warned.has("birthday")) {
    warned.add("birthday");
    log?.warn("board.setting_unreadable", { setting: "birthday", count: unreadable });
  }

  const snow = SNOW_LINE.exec(rulesText);
  if (snow) settings.snow = snow[1]!.toLowerCase() === "on";

  for (const setting of missing) {
    if (warned.has(setting)) continue;
    warned.add(setting);
    log?.warn("board.setting_default", { setting });
  }
  return settings;
}

/** Minutes since midnight for HH:MM. */
export function minutesOf(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

/** True if `now` (HH:MM) is in the dim window, which may wrap past midnight. */
export function isDim(now: string, settings: BoardSettings): boolean {
  const t = minutesOf(now);
  const from = minutesOf(settings.dimFrom);
  const until = minutesOf(settings.dimUntil);
  return from <= until ? t >= from && t < until : t >= from || t < until;
}

/**
 * Whether to use the night colour scheme, given whether it's the dim window
 * (`night`). The scheme is the family's choice (#231); "night", all day, is
 * the default (#160). The dim window always brings the logo's night touches
 * (the owl, the quiet moments, dimmer decorations), whatever the scheme.
 */
export function nightColours(night: boolean, settings: Pick<BoardSettings, "scheme">): boolean {
  return settings.scheme === "night" || (settings.scheme === "auto" && night);
}
