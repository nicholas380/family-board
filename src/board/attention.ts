import { localNow } from "../time.js";
import type { BoardData, BoardItem } from "./data.js";
import { type BoardSettings, minutesOf } from "./settings.js";
import { whoAndDoer } from "./shared.js";

/**
 * The attention strip: things that have been missed, or soon will be. It's
 * only shown when there's something on it, so its appearance is what gets
 * noticed. Most urgent first; each item appears once, under its most urgent
 * reason.
 *
 * - Overdue tasks: red.
 * - Tomorrow's prep not done after the evening check: amber, then red after
 *   bedtime.
 * - A task due today or tomorrow that nobody has taken on: amber.
 * - Items to check (Needs sorting) older than the stale threshold: one
 *   amber line with the count, linking to the Inbox on Home.
 *
 * Prefixes are short so the title gets the room ("Tomorrow: …", not "Not
 * ready for tomorrow: …"). The dot is who it's about; when someone else is
 * doing it, their name goes with the prefix: "Tomorrow, Sam: …".
 */

export type AttentionLevel = "red" | "amber";

export interface AttentionItem {
  level: AttentionLevel;
  /** What the strip says, e.g. "Overdue: Order dog food". */
  text: string;
  /** Where tapping it goes: a tab and the row's anchor. */
  href: string;
  /** Who it's about (or, failing that, who it's for), if anyone, for the colour dot. */
  who: string | null;
}

/** The row anchor for an item, so the strip can link straight to it. */
export function anchorFor(item: Pick<BoardItem, "kind" | "id">): string {
  return `${item.kind}-${item.id.replace(/[^A-Za-z0-9_-]/g, "")}`;
}

const DAY_MS = 86_400_000;

export function buildAttention(data: BoardData, now: Date, timeZone: string, settings: BoardSettings): AttentionItem[] {
  const local = localNow(now, timeZone);
  const minutes = minutesOf(local.time);
  const seen = new Set<string>();
  const red: AttentionItem[] = [];
  const amber: AttentionItem[] = [];
  const add = (level: AttentionLevel, item: BoardItem, prefix: string, href: string) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    const { who, doer } = whoAndDoer(item.about, item.assignee);
    const text = `${doer ? `${prefix}, ${doer}` : prefix}: ${item.title}`;
    (level === "red" ? red : amber).push({ level, text, href: `${href}#${anchorFor(item)}`, who });
  };
  const tabFor = (item: BoardItem) => (item.project === "Shopping" ? "/board/shopping" : "/board/tasks");

  // Overdue: due before today and still open.
  for (const item of data.today.tasks) {
    if (item.date !== null && item.date < data.today.date) add("red", item, "Overdue", tabFor(item));
  }

  // Tomorrow's prep, once it's evening.
  if (minutes >= minutesOf(settings.eveningCheck)) {
    const late = minutes >= minutesOf(settings.bedtime);
    for (const item of [...data.tomorrow.prep, ...data.tomorrow.tasks]) {
      if (item.project === "Shopping") continue;
      add(late ? "red" : "amber", item, "Tomorrow", "/board");
    }
  }

  // Due today or tomorrow, and nobody has taken it on.
  for (const item of [...data.today.tasks, ...data.tomorrow.prep, ...data.tomorrow.tasks]) {
    if (item.assignee || item.project === "Shopping" || item.proposed) continue;
    add("amber", item, "Nobody's doing", tabFor(item));
  }

  const result = [...red, ...amber];

  // Things to check that have been waiting too long: one line, not one per item.
  const cutoff = now.getTime() - settings.staleDays * DAY_MS;
  const stale = data.needsSorting.filter((i) => i.createdAt !== null && Date.parse(i.createdAt) < cutoff);
  if (stale.length > 0) {
    result.push({
      level: "amber",
      text: stale.length === 1 ? "1 thing to check" : `${stale.length} things to check`,
      href: "/board#inbox",
      who: null,
    });
  }
  return result;
}
