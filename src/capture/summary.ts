import type { ExtractedEvent, ExtractedTask, IsoDate } from "../domain/types.js";
import { spokenDate, spokenDays } from "../time.js";

/**
 * The reply Siri or Alexa reads aloud. It's built from what was actually
 * saved, not from Claude's own summary, so it can't claim something was added
 * when the write failed.
 *
 * Example: "Added swimming kit to Kids for Thursday, and PE day to the
 * calendar for Friday. I've also suggested packing the PE bag for Thursday,
 * marked Proposed."
 */

export interface CaptureResult {
  /** `proposed`: saved for a person to confirm ("needs sorting"). */
  tasks: { item: ExtractedTask; ok: boolean; proposed: boolean }[];
  events: { item: ExtractedEvent; ok: boolean; proposed: boolean; savedForSorting: boolean }[];
}

export function buildSummary(result: CaptureResult, today: IsoDate): string {
  const when = (date: IsoDate | null) => (date ? ` for ${spokenDate(date, today)}` : "");
  const taskPhrase = (t: ExtractedTask) => `${t.title} to ${t.project}${when(t.dueDate)}`;
  const eventPhrase = (e: ExtractedEvent) =>
    e.lastDate && e.lastDate > e.date ? `${e.title} to the calendar, ${spokenDays(e.date, e.lastDate, today)}` : `${e.title} to the calendar${when(e.date)}`;

  const okTasks = result.tasks.filter((t) => t.ok);
  const okEvents = result.events.filter((e) => e.ok);
  const added = <T extends { proposed: boolean; item: unknown }>(list: T[]) => list.filter((x) => !x.proposed).map((x) => x.item as T["item"]);
  const toSort = <T extends { proposed: boolean; item: unknown }>(list: T[]) => list.filter((x) => x.proposed).map((x) => x.item as T["item"]);

  // Shopping items are grouped: "milk, bread and eggs to Shopping".
  const shopping = added(okTasks).filter((t) => t.project === "Shopping");
  const asked = [
    ...added(okTasks).filter((t) => t.project !== "Shopping").map(taskPhrase),
    ...(shopping.length > 0 ? [`${joinAnd(shopping.map((t) => t.title))} to Shopping`] : []),
    ...added(okEvents).map(eventPhrase),
  ];
  const suggested = [
    ...toSort(okTasks).map((t) => `${t.title}${when(t.dueDate)}`),
    ...toSort(okEvents).map(eventPhrase),
  ];

  const sentences: string[] = [];
  if (asked.length > 0) sentences.push(`Added ${joinList(asked)}.`);
  if (suggested.length > 0) {
    sentences.push(`I've ${asked.length > 0 ? "also " : ""}suggested ${joinList(suggested)}, marked Proposed.`);
  }

  const sorted = result.events.filter((e) => !e.ok && e.savedForSorting).map((e) => e.item.title);
  const lostEvents = result.events.filter((e) => !e.ok && !e.savedForSorting).map((e) => e.item.title);
  const lostTasks = result.tasks.filter((t) => !t.ok).map((t) => t.item.title);
  if (sorted.length > 0) {
    sentences.push(`I couldn't reach the calendar, so I've saved ${joinAnd(sorted)} to needs sorting.`);
  }
  const lost = [...lostTasks, ...lostEvents];
  if (lost.length > 0) sentences.push(`I couldn't save ${joinAnd(lost)}. Please try again.`);

  return sentences.join(" ") || "Sorry, I couldn't save that just now. Please try again in a minute.";
}

/** "a", "a, and b", "a, b, and c": the comma keeps long spoken items apart. */
function joinList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

/** "a", "a and b", "a, b and c": for short names. */
function joinAnd(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}
