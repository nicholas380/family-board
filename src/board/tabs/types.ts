import type { Child } from "hono/jsx";
import type { BoardData } from "../data.js";
import type { Inbox } from "../inbox.js";
import type { BoardSettings } from "../settings.js";

/**
 * One tab on the wall board. Each tab is a self-contained module that renders
 * only its own content from the board data; the header, attention strip, tab
 * bar and footer come from the shared Shell. Adding a tab means adding a file
 * to this folder and listing it in ./index.ts. The screen only ever loads the
 * tab being viewed.
 */
export interface BoardTab {
  id: "home" | "calendar" | "tasks" | "shopping";
  /** The page title. */
  title: string;
  /** Whether the tab shows the Inbox, so the activity log is read for it. */
  inbox?: boolean;
  render(context: TabContext): Child;
}

export interface TabContext {
  data: BoardData;
  csrf: string;
  settings: BoardSettings;
  nightColours: boolean;
  /** Today in the family's timezone (YYYY-MM-DD). */
  today: string;
  /** When the page is being made. */
  now: Date;
  /** Where action forms on this tab send you back to ("" for Home). */
  back: string;
  /** Who can say "I'll do it": the people with phones set up. */
  people: string[];
  /** The household's names, for "Who's it about?" on an event (#132): the rules Doc's, plus the people with phones. */
  aboutNames: string[];
  /** Whether the islands bundle is loaded: wrap interactive parts in <Island>. */
  islands: boolean;
  /** Query parameters, already read from the URL (unvalidated). */
  query: Record<string, string | undefined>;
  /** The family's timezone. */
  timeZone: string;
  /** The Inbox, for Home and Tasks (null on the other tabs). */
  inbox: Inbox | null;
  /** Whether items can be changed from the board (the Change button). */
  canChange: boolean;
  /** Whether voice capture is set up, for Home's "Say or type what to add" box. */
  canAdd?: boolean;
  /** Whether the Calendar and Tasks tabs have their own add box (#144). */
  canTabAdd?: boolean;
  /** Shopping's "Recently bought" (?bought=1): the ticked-off items, or "unavailable" if Todoist couldn't say. Absent when not asked for. */
  bought?: { id: string; title: string; at: string }[] | "unavailable";
  /** Whether speech-to-text is set up too, for the mic on Home and Shopping (#78). */
  canSpeak?: boolean;
}
