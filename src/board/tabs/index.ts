import { calendarTab } from "./calendar.js";
import { homeTab } from "./home.js";
import { shoppingTab } from "./shopping.js";
import { tasksTab } from "./tasks.js";
import type { BoardTab } from "./types.js";

/** The board's tabs, in the order they appear. */
export const tabs: BoardTab[] = [homeTab, calendarTab, tasksTab, shoppingTab];

export function findTab(id: string): BoardTab | undefined {
  return tabs.find((tab) => tab.id === id);
}
