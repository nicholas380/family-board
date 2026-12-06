import type { ComponentType } from "preact";
import { AddBox } from "./AddBox.js";
import { Inbox } from "./Inbox.js";
import { Items } from "./Items.js";
import { Shopping } from "./Shopping.js";
import { TabAddBox } from "./TabAdd.js";

/** The islands, by the name in data-island. */
export const islands: Record<string, ComponentType<any>> = { items: Items, shopping: Shopping, inbox: Inbox, add: AddBox, tabadd: TabAddBox };
