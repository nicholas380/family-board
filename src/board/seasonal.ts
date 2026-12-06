import type { BoardSettings } from "./settings.js";

/**
 * The header's seasonal and birthday touches (#41) for a given local date
 * (Europe/London, "YYYY-MM-DD"):
 *
 * - Snow: now and then a snowfall in the header, from 1 December to
 *   6 January (Twelfth Night), day and night, unless the rules Doc says
 *   "Snow: off".
 * - Tree: a Christmas tree in the courtyard, still, day and night, from
 *   8 December (a week into the snow season) to 6 January. "Snow: off"
 *   doesn't take it down.
 * - Birthday: bunting and balloons, all day, on a birthday the rules Doc
 *   lists ("Birthday for <name>: 18 September"). A 29 February birthday is
 *   kept on 28 February in other years.
 *
 * The birthdays come from the Doc; only the seasons are fixed here.
 */
export interface Touches {
  snow: boolean;
  tree: boolean;
  birthday: boolean;
}

export const NO_TOUCHES: Touches = { snow: false, tree: false, birthday: false };

/** The snow season: 1 December to 6 January. */
export function inSnowSeason(month: number, day: number): boolean {
  return month === 12 || (month === 1 && day <= 6);
}

/** The Christmas tree's season: 8 December to 6 January. */
export function inTreeSeason(month: number, day: number): boolean {
  return (month === 12 && day >= 8) || (month === 1 && day <= 6);
}

const isLeap = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

export function touchesFor(date: string, settings: BoardSettings): Touches {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return NO_TOUCHES;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const birthday = settings.birthdays.some(
    (b) => (b.month === month && b.day === day) || (b.month === 2 && b.day === 29 && !isLeap(year) && month === 2 && day === 28),
  );
  return { snow: settings.snow && inSnowSeason(month, day), tree: inTreeSeason(month, day), birthday };
}
