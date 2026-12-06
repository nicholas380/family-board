import type { IsoDate } from "../domain/types.js";
import { duplicateKey } from "../email/helpers.js";
import type { CalendarStore, StoredEvent } from "../integrations/types.js";
import { addDays } from "../time.js";

/**
 * How far around today the email job and /share first read the calendar,
 * for items already on it. Shared by both.
 */
export const EXISTING_DAYS_BACK = 7;
export const EXISTING_DAYS_AHEAD = 180;

/** The events read so far, their duplicate keys, and the last day read. */
export interface KnownEvents {
  events: StoredEvent[];
  keys: Set<string>;
  /** Every event up to and including this day has been read. */
  through: IsoDate;
}

/** The first window's last day, for `KnownEvents.through`. */
export function existingThrough(today: IsoDate): IsoDate {
  return addDays(today, EXISTING_DAYS_AHEAD);
}

/**
 * Makes sure the calendar has been read out to the furthest of `dates`,
 * before new events are checked against it (#206). The first read stops 180
 * days ahead, so term dates for next year went in twice. Reads the days
 * after `known.through` up to that date in one lookup, adds what it finds to
 * `events` and `keys`, and moves `through` on. Does nothing if every date is
 * already covered. Returns how many events it found.
 *
 * Throws if the calendar can't be read: the caller decides whether to go on
 * without the check.
 */
export async function coverDates(calendar: CalendarStore, known: KnownEvents, dates: readonly IsoDate[]): Promise<number> {
  const furthest = dates.reduce<IsoDate | null>((max, d) => (max === null || d > max ? d : max), null);
  if (furthest === null || furthest <= known.through) return 0;
  const found = await calendar.listBetween(addDays(known.through, 1), furthest);
  for (const e of found) {
    known.events.push(e);
    known.keys.add(duplicateKey("event", e.title, e.date));
  }
  known.through = furthest;
  return found.length;
}
