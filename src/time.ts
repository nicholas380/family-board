import type { IsoDate } from "./domain/types.js";

/**
 * Dates and times in the family's timezone (Europe/London by default).
 * Never use the server's local timezone: Cloud Run runs in UTC.
 */

export interface LocalNow {
  /** YYYY-MM-DD */
  date: IsoDate;
  /** HH:MM, 24-hour */
  time: string;
  /** "Wednesday" */
  dayName: string;
}

export function localNow(now: Date, timeZone: string): LocalNow {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    time: `${get("hour")}:${get("minute")}`,
    dayName: get("weekday"),
  };
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** Calendar arithmetic on a date string. Uses UTC internally so DST can't shift it. */
function toUtc(date: IsoDate): Date {
  return new Date(`${date}T00:00:00Z`);
}

export function addDays(date: IsoDate, days: number): IsoDate {
  const d = toUtc(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: IsoDate, to: IsoDate): number {
  return Math.round((toUtc(to).getTime() - toUtc(from).getTime()) / 86_400_000);
}

export function dayNameOf(date: IsoDate): string {
  return DAY_NAMES[toUtc(date).getUTCDay()]!;
}

function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13;
  const suffix = teen ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${suffix}`;
}

/**
 * A date as it should be spoken, relative to today:
 * "today", "tomorrow", "Thursday" (within the week), "Friday the 4th" (this
 * month), or "Friday the 4th of December".
 */
/** "from Sunday the 27th until Tuesday the 29th" for an event over several days (#228), or `spokenDate` for one day. */
export function spokenDays(date: IsoDate, lastDate: IsoDate | null | undefined, today: IsoDate): string {
  return lastDate && lastDate > date ? `from ${spokenDate(date, today)} until ${spokenDate(lastDate, today)}` : spokenDate(date, today);
}

export function spokenDate(date: IsoDate, today: IsoDate): string {
  const diff = daysBetween(today, date);
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  if (diff > 1 && diff < 7) return dayNameOf(date);
  const d = toUtc(date);
  const base = `${dayNameOf(date)} the ${ordinal(d.getUTCDate())}`;
  return date.slice(0, 7) === today.slice(0, 7) ? base : `${base} of ${MONTH_NAMES[d.getUTCMonth()]}`;
}

