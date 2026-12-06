/**
 * Constants and types the server and the board's islands (the browser
 * bundle) both use. No imports: anything here ends up in the islands bundle.
 */

/** The longest note a person can write on the board. */
export const NOTE_MAX = 500;

/** The longest Shopping item. */
export const SHOPPING_MAX = 200;

/** The tray's and item page's link to the email an item came from (#198). */
export const ORIGINAL_EMAIL = "Original email";

/** The tray's and item page's link to the shared PDF or picture an item came from (#199). */
export function originalFileLabel(kind: "pdf" | "image"): string {
  return kind === "pdf" ? "Original PDF" : "Original picture";
}

/** An activity record ID, as the Inbox sends it. */
export const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** How long a ticked task or deleted Shopping item can be put back. */
export const UNDO_WINDOW_MS = 10 * 60 * 1000;

export type ActionOutcome =
  | "done"
  | "not-found"
  | "not-allowed"
  | "too-late"
  | "nothing-to-do"
  /** Keep or Remove on a task that's already completed or gone (#104): the row goes. */
  | "already-done"
  | "failed"
  /** Change: the item changed since the preview (or since the change, for Undo). */
  | "stale"
  /** Change: too many previews from this screen lately. */
  | "too-many"
  /** Change: Claude couldn't make a change of it, or it's outside what a change may do. */
  | "not-understood";

/** The longest change a person can type on the board (the server checks the same). */
export const CHANGE_TEXT_MAX = 300;
export const CHANGE_PLACEHOLDER = "e.g. starts half an hour later, now at the leisure centre, move to Friday";

/** Home's "Say or type what to add" box: the same cap as /voice. */
export const ADD_TEXT_MAX = 1000;
export const ADD_PLACEHOLDER = "e.g. loo roll, and a party Saturday at 4pm";
/** Adds from the box per screen session, per hour. Each one is a Claude call, so a stuck key can't run up a bill. */
export const ADDS_PER_HOUR = 30;
/**
 * The box's element ID. The board's script doesn't reload the page while it
 * has text in it, and carries the text over when it swaps the page in place,
 * so the minute's refresh never wipes half-typed words.
 */
export const DRAFT_ID = "fb-add-text";
/**
 * Home's "+ Add" (#152): a <details> that holds the box, closed until tapped.
 * The board's script keeps it open across its refreshes, and focuses the box
 * when it opens.
 */
export const ADD_TOGGLE_ID = "fb-add";

/**
 * Home's "Later this week": a <details> holding the events after tomorrow.
 * The board's script keeps it open across in-place refreshes while someone
 * is using the board; the idle reload closes it again.
 */
export const LATER_ID = "fb-later";

/** The Calendar and Tasks tabs' add boxes (#144): each makes only its own kind of item. */
export type TabAddKind = "event" | "task";
export const TAB_ADD: Record<TabAddKind, { label: string; placeholder: string; back: string; tab: string }> = {
  event: { label: "Add to the calendar", placeholder: "e.g. swimming Saturday at 10", back: "/calendar", tab: "Calendar" },
  task: { label: "Add a task", placeholder: "e.g. book the vet by Friday", back: "/tasks", tab: "Tasks" },
};
/** One item a tab's add box will make, as its preview shows it. */
export interface TabAddItem {
  title: string;
  /** "Sat 28 Nov, 10:00 to 11:00", "At the leisure centre", "Guessed: 6 read as 6pm"… */
  lines: string[];
}
/** What a tab's add box will make, before anything is saved. Add sends the token (good for 10 minutes). */
export interface TabAddPreview {
  token: string;
  items: TabAddItem[];
}

/** The mic (#78): the longest recording, in seconds. The board stops there on its own. */
export const MIC_MAX_SECONDS = 30;
/** The largest clip the server takes. 30 seconds of Opus is well under 200 KB. */
export const AUDIO_MAX_BYTES = 500 * 1024;
/** Clips turned into text per screen session, per hour. Each is billed by Google past the free minutes. */
export const TRANSCRIBES_PER_HOUR = 30;
/** What POST /board/api/transcribe answers: the words heard, or "" with ok false. */
export interface TranscribeResult {
  ok: boolean;
  text: string;
}

/** One line of a change preview: "Time 14:00 → 14:30". */
export interface ChangeLine {
  label: string;
  from: string;
  to: string;
}

/** What a change preview says. */
export interface ChangePreview {
  /** What Apply sends. Good for 10 minutes. */
  token: string;
  lines: ChangeLine[];
  /** "Also moves 2 prep tasks.", or "". */
  also: string;
}

/** One item a change heard in Home's box could mean (#80), with its preview ready. */
export interface HeardChoice {
  kind: "task" | "event";
  id: string;
  title: string;
  /** "Sun 29 Nov 10:00", or "" for a task with no date. */
  when: string;
  preview: ChangePreview;
}

/** An Undo the board can offer: re-open a ticked task, put a kept item back to check, or put back a deleted Shopping item. */
export interface UndoAction {
  /** change-undo: `id` is the change's token. */
  action: "undo" | "unconfirm" | "undismiss" | "restore" | "change-undo" | "unabout" | "unmove" | "unconvert";
  id: string;
  /** unconfirm, undismiss: whether it's a task or an event. Tasks otherwise. */
  kind?: "task" | "event";
}

/** What POST /board/api/actions/:action answers. */
/** One thing a typed add saved, and where it went (from what was actually saved). */
export interface AddedItem {
  title: string;
  /** "Shopping", the task's project, or "calendar". */
  where: string;
  /** YYYY-MM-DD, or null. */
  date: string | null;
  /** True when it's Proposed: it waits in the Inbox to be checked. */
  check: boolean;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Loo roll → Shopping", "PE kit → Kids, Fri 27 Nov (check it in the Inbox)". */
export function addedLine(item: AddedItem): string {
  const m = item.date ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(item.date) : null;
  const day = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
  const when = day ? ", " + DAY_NAMES[day.getUTCDay()] + " " + day.getUTCDate() + " " + MONTH_NAMES[day.getUTCMonth()] : "";
  return item.title + " → " + item.where + when + (item.check ? " (check it in the Inbox)" : "");
}

export interface ApiResult {
  /** True when the change was made, or there was nothing to change. */
  ok: boolean;
  outcome: ActionOutcome;
  /** How to put it back: "undo" a tick, "unconfirm" a Keep, "undismiss" a Dismiss, or "restore" a deleted Shopping item. */
  undo?: UndoAction;
  /** add, restore: the Shopping item's new ID. */
  id?: string;
  /** change-preview: the change to show, with its token for Apply. */
  preview?: ChangePreview;
  /** change-preview, when nothing can change: why, in one line. voice-add: why nothing was added. */
  reason?: string;
  /** voice-add: what was saved, and where. */
  added?: AddedItem[];
  /** voice-add: a change heard in the words: one item to preview, or several to pick from. Nothing is written until Apply. */
  choices?: HeardChoice[];
  /** tab-add-preview (#144): what Add will make. Nothing is saved yet. */
  tabAdd?: TabAddPreview;
  /** convert-start (#162): what the conversion box asks for. */
  convertStart?: ConvertStartView;
  /** convert-preview (#162): the new item as it will be. Nothing is written yet. */
  convertPreview?: ConvertPreviewView;
}

/** What making a task into an event (a day, times) or an event into a task (a project) starts with (#162). */
export interface ConvertStartView {
  /** Task to event: the due day and time, if it has them. */
  date: string | null;
  startTime: string | null;
  /** Event to task: the projects to pick from. */
  projects: readonly string[];
}

/** A conversion's preview (#162): the new item's lines, what happens to the original, and what Convert sends back. */
export interface ConvertPreviewView {
  lines: { label: string; value: string }[];
  original: string;
  stamp: string;
  input: Record<string, string>;
}

/** What the board says after an action or an add. */
export const MESSAGES: Record<string, string> = {
  done: "Done.",
  kept: "Kept.",
  removed: "Removed.",
  seen: "Marked as seen.",
  deleted: "Deleted.",
  added: "Added.",
  invalid: "That didn't look right. Please try again.",
  "nothing-to-do": "Nothing to change.",
  "already-done": "This was already done.",
  "not-found": "That item isn't there any more.",
  "not-allowed": "That can't be done from the board.",
  "too-late": "Too late to undo that.",
  failed: "Something went wrong. Please try again.",
  changed: "Changed.",
  about: "Updated who it's about.",
  stale: "This changed since the preview. Please try again.",
  /** Undo on "Who's it about?" when someone has changed who it's about again since. */
  "about-stale": "Someone changed who it's about since, so it was left as it is.",
  /** A task moved on the board (#168): "moved-" and the project, in lower case. */
  "moved-admin": "Moved to Admin.",
  "moved-home": "Moved to Home.",
  "moved-kids": "Moved to Kids.",
  /** Move's Undo when the task has been moved again since (#168). */
  "move-stale": "Someone moved it again since, so it was left where it is.",
  /** A task made into an event, or an event into a task (#162), and why one can't be. */
  "converted-event": "Made into a calendar event.",
  "converted-task": "Made into a task.",
  "convert-repeats": "It repeats, so it can't be converted on the board.",
  "convert-part": "It's part of another task, or has subtasks of its own, so it can't be converted on the board.",
  "convert-linked": "It's linked to other tasks or events, so it can't be converted on the board.",
  "convert-days": "It covers several days, so it can't become a task.",
  "convert-when": "Pick a day. An end time needs a start time before it.",
  "convert-project": "Pick Admin, Home or Kids.",
  /** Undo when the new item has been changed since. */
  "convert-stale": "Someone changed the new one since, so it was left as it is.",
  "too-many": "Too many changes in a row, try again later.",
  "too-many-adds": "Too many adds in a row. Please try again later.",
  "not-understood": "I can only change this item's title, date, time, place or details.",
  ignored: "Ignored.",
  "suggestion-stale": "This event has changed since the suggestion, so nothing was changed.",
  "suggestion-too-long": "Too long to apply here. Change it in Google Calendar.",
};

/**
 * One task or event row, worked out on the server (dates, colours, which
 * buttons it gets) so the server HTML and the island agree.
 */
export interface RowView {
  kind: "task" | "event";
  id: string;
  /** The row's element ID, for the attention strip's links. */
  anchor: string;
  title: string;
  proposed: boolean;
  /** "due today · Bring a coat", or "". */
  meta: string;
  /** Overdue: the meta line is red. */
  late: boolean;
  /** An all-day event on the Calendar list: the row is tinted (#172). */
  allDay?: boolean;
  /** Who it's about (or, if nobody in particular, who it's assigned to): the label and colour. */
  who: string | null;
  /** The person's colour (the dot, and an event's side mark). */
  colour: string;
  /** Who's doing it, when that's someone other than `who`: shown as its own line. */
  doer: string | null;
  /** The doer's colour, or "" when there's no doer. */
  doerColour: string;
  /** Notes written on the board. */
  notes: string[];
  /** Who sent it and how ("From Alex, via ChatGPT"): shown in the tray, not on the row (#184). */
  source?: string;
  /** The whole write-up, when the meta line leaves some out: shown in the tray (#200). */
  details?: string;
  /**
   * Where the item came from, to read on the board (#198): "Original email",
   * a page of its own. Shown in the tray; only on rows that carry one.
   */
  original?: { href: string; label: string };
  /** The shared PDF or picture it came from, kept for the board (#199): "Original PDF", a page of its own. */
  originalFile?: { href: string; label: string };
  /** With `details`: the meta line without the note ("due fri 27"), shown while the tray is open so the note isn't there twice. */
  metaWhen?: string;
  confirm: boolean;
  dismiss: boolean;
  /** Can have a note added (the Note button). */
  note: boolean;
  /** Shopping: × deletes it. */
  delete: boolean;
  /** The claim page ("I'll do it", or tapping who's doing it to change it), or null when there's no picking here. */
  claimHref: string | null;
  /** Someone's doing it, and it can be changed (#110): the claim line is tappable. */
  claimed: boolean;
  /** Who it's about, before anyone claimed it, and their colour: what the row goes back to when nobody's doing it. */
  about: string | null;
  aboutColour: string;
  /** Every colour for `who` when an event is about more than one person, otherwise just the one (#132). */
  whoColours?: string[];
  /** The "Who's it about?" page for an event, or null when there's no picking here (#132). */
  aboutHref?: string | null;
  /** A task's project, when it can be moved between Admin, Home and Kids (#168). */
  project?: string;
  /** The "Move to" page for a task, or null when it can't be moved here (#168). */
  moveHref?: string | null;
  /** The page that makes a task into an event or an event into a task (#162), or null when it can't be here. */
  convertHref?: string | null;
  /** Change: the change page (without JavaScript), or null when it can't be changed here. */
  changeHref: string | null;
  /**
   * The row's actions page (without JavaScript): tapping the title goes there
   * (#151). Null when the row has no actions behind its title.
   */
  trayHref?: string | null;
}

/** What's behind a row's title (#151), in the order the tray shows them. */
export type TrayAction = "claim" | "note" | "change" | "about" | "move" | "convert";

/** The actions a row's tray offers: the same ones the island's tray and the no-script item page show. */
export function trayActions(row: Pick<RowView, "claimHref" | "note" | "changeHref" | "aboutHref" | "moveHref" | "convertHref">): TrayAction[] {
  const out: TrayAction[] = [];
  if (row.claimHref) out.push("claim");
  if (row.note) out.push("note");
  if (row.changeHref) out.push("change");
  if (row.aboutHref) out.push("about");
  if (row.moveHref) out.push("move");
  if (row.convertHref) out.push("convert");
  return out;
}

/**
 * Who a row or attention item is labelled with, and who's doing it. The
 * label is who it's about, so "Jo" stays "Jo" after someone claims it;
 * a task about nobody in particular shows whoever it's assigned to. The doer
 * is only given when it's someone else.
 */
export function whoAndDoer(about: string | null, assignee: string | null): { who: string | null; doer: string | null } {
  const who = about || assignee || null;
  return { who, doer: assignee && assignee !== who ? assignee : null };
}

/** Someone who can say "I'll do it", with their colour on the board. */
export interface Person {
  name: string;
  colour: string;
}

/** Props for the "items" island: one list of rows. */
export interface ItemsProps {
  csrf: string;
  rows: RowView[];
  empty: string;
  /** Who can say "I'll do it" (the same people as /board/claim). */
  people?: Person[];
  /** The household, for "Who's it about?" on an event (#132). */
  aboutPeople?: Person[];
  /** Offer Speak on the Change and Note boxes (#109). */
  mic?: boolean;
}

/** Props for the "shopping" island: the add box and the list. */
export interface ShoppingProps {
  csrf: string;
  rows: RowView[];
  empty: string;
  /** Items deleted in the last 10 minutes, still with an Undo. */
  deleted: { id: string; title: string; msLeft: number }[];
  /** Offer the mic by the Add box (#78). */
  mic?: boolean;
}

/** "Shopping · 3 to buy" */
export const shoppingHeading = (n: number): string => "Shopping · " + (n === 1 ? "1 to buy" : n + " to buy");

// ---------------------------------------------------------------------------
// The Inbox (Home, and "To check" on Tasks)
// ---------------------------------------------------------------------------

/** How many Inbox rows Home shows before "Show all". */
export const INBOX_PREVIEW = 3;
/**
 * How long with no touch, scroll or key press before the board counts as
 * left alone: a shown-in-full Inbox folds back to INBOX_PREVIEW rows, and
 * the board's regular refresh, held while someone is using it, can run (#124).
 */
export const IDLE_MS = 3 * 60 * 1000;
/**
 * After this long with no input the regular refresh runs even with a box
 * left open or a text box focused; never while recording, while a request
 * is on its way, or with typed words that the refresh would lose.
 */
export const REFRESH_LIMIT_MS = 10 * 60 * 1000;
/** What counts as someone using the board, for IDLE_MS. */
export const INPUT_EVENTS = ["touchstart", "mousedown", "keydown", "wheel", "scroll"] as const;
export const INBOX_EMPTY = "Nothing new. Family Board will put anything it adds or changes here.";

/**
 * What kind of Inbox row. All but "new" and "changed" need a person; those
 * two are for knowing, and go once Seen (or after 7 days).
 */
export type InboxType = "check-task" | "check-event" | "couldnt-read" | "couldnt-add" | "suggested" | "new" | "changed";

export const INBOX_LABELS: Record<InboxType, string> = {
  "check-task": "Check new task",
  "check-event": "Check new event",
  "couldnt-read": "Couldn't read",
  "couldnt-add": "Couldn't add",
  suggested: "Change to your event",
  new: "New",
  changed: "Changed",
};

export const needsYou = (type: InboxType): boolean => type !== "new" && type !== "changed";

/** The label's colour: amber for rows that need a person, green for New, blue for Changed. */
export const inboxTone = (type: InboxType): "amber" | "green" | "blue" =>
  type === "new" ? "green" : type === "changed" ? "blue" : "amber";

/** One Inbox row, worked out on the server so the server HTML and the island agree. */
export interface InboxRowView {
  type: InboxType;
  kind: "task" | "event";
  id: string;
  /** The row's element ID. */
  anchor: string;
  title: string;
  /** Rows that need a person: what Family Board did and what it's asking. "" otherwise. */
  question: string;
  /** Changed rows (and suggestions): the change, shortened. "" otherwise. */
  change: string;
  /** Who it's about (or who it's for), with their colour. */
  who: string | null;
  colour: string;
  /** Where it went: "Kids · due Tue 1 Dec", "Calendar · Wed 9 Dec, 16:00". */
  where: string;
  /** Where it came from and when: "Email: KS1 Nativity · today 19:21". */
  source: string;
  /** The activity records this row stands for, so Seen (or a suggestion's Apply change and Ignore) can send them. */
  records: string[];
  /** Change: the change page (without JavaScript), or null. */
  changeHref: string | null;
  /** Buttons: Keep (confirm), Remove (dismiss), Done (complete), Seen. */
  keep: boolean;
  remove: boolean;
  done: boolean;
  seen: boolean;
}

/** Props for the "inbox" island. */
export interface InboxProps {
  csrf: string;
  rows: InboxRowView[];
  /** "home": the Inbox section, with its header, Seen all new and Show all. "tasks": the To check list only. */
  mode: "home" | "tasks";
  /** Home: everything was asked for (?inbox=all). */
  expanded: boolean;
  /** The mic is set up: a row's Change box has Speak, as the task lists' do (#109, #144). */
  mic?: boolean;
}

/** "2 need you · 5 new or changed" */
export function inboxSummary(needYou: number, newOrChanged: number): string {
  const parts: string[] = [];
  if (needYou > 0) parts.push(needYou + (needYou === 1 ? " needs you" : " need you"));
  if (newOrChanged > 0) parts.push(newOrChanged + " new or changed");
  return parts.join(" · ");
}
