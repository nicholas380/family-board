import type { BoardChangeAnswer, CaptureExtraction, EmailExtraction, Extraction, IsoDate, ProposedEvent, ProposedTask, Source, QuickHeard } from "../domain/types.js";

/**
 * The service talks to outside systems only through these interfaces.
 * Real implementations (Todoist, Google, Claude) and test fakes both satisfy
 * them, so the rest of the code never depends on a particular service.
 */

/** Marker written into items the service creates, so it knows which ones it may update. */
export const CREATED_BY_MARKER = "Added by Family Board";

/** The Todoist projects the service writes to. Each must exist in Todoist. */
export const PROJECTS = ["Home", "Kids", "Admin", "Shopping"] as const;
export type ProjectName = (typeof PROJECTS)[number];
/**
 * The projects a person can move a task between on the wall board (#168). Shopping is left out.
 */
export const MOVE_PROJECTS = ["Admin", "Home", "Kids"] as const;
export type MoveProject = (typeof MOVE_PROJECTS)[number];
export const isMoveProject = (p: string): p is MoveProject => (MOVE_PROJECTS as readonly string[]).includes(p);

/** The Todoist label for items waiting for a person to confirm them. */
export const PROPOSED_LABEL = "Proposed";

export interface StoredTask extends ProposedTask {
  id: string;
  completed: boolean;
  /** True while the item is waiting for a person to confirm it. */
  proposed: boolean;
  createdByService: boolean;
  /** For a prep task the service created with an event: that event's ID. */
  forEventId: string | null;
  /** When it was created (ISO), if the store says. */
  createdAt: string | null;
  /** When it last changed (ISO), if the store says. The board's change preview checks it. */
  updatedAt?: string | null;
}

/** A task that has been ticked off. */
export interface CompletedTask {
  id: string;
  title: string;
  /** When it was ticked off (ISO). */
  completedAt: string;
}

/** Fields of a task the service may change. Undefined means leave as it is. */
export interface TaskChanges {
  title?: string;
  dueDate?: IsoDate | null;
  notes?: string;
  /** Who's doing it ("For:" line). */
  assignee?: string | null;
}

export interface StoredEvent extends ProposedEvent {
  id: string;
  /** True while the item is waiting for a person to confirm it. */
  proposed: boolean;
  createdByService: boolean;
  /** When it was created (ISO), if the store says. */
  createdAt: string | null;
  /** When it last changed (ISO), if the store says. The board's change preview checks it. */
  updatedAt?: string | null;
  /** True for one occurrence of a repeating event. */
  recurring?: boolean;
  /**
   * For a linked event the service created for a routine change (a later
   * pick-up): the main event's ID. It moves and is cancelled with it.
   */
  forEventId?: string | null;
  /**
   * An event that covers several days (school holidays, a trip from Thursday
   * 17:00 to Sunday 18:00): its last day. For a timed event, the day it ends
   * (the day before, when it ends at midnight). Absent or null when it's one day.
   */
  lastDate?: IsoDate | null;
}

/** Tasks and shopping. Backed by Todoist. */
export interface TaskStore {
  listOpen(): Promise<StoredTask[]>;
  listDueBetween(from: IsoDate, to: IsoDate): Promise<StoredTask[]>;
  /** The task as it is now, or null if it doesn't exist (or is already completed). */
  get(id: string): Promise<StoredTask | null>;
  /**
   * `signal` aborts the write when capture's time budget runs out.
   * `forEventId` links a prep task to the event it's for.
   * `byPerson` leaves out Family Board's marker, so the task is a person's
   * (createdByService false). Only for the board's conversion of a person's
   * event into a task (#162), so it stays theirs.
   */
  add(
    task: ProposedTask,
    options: { proposed: boolean; signal?: AbortSignal; forEventId?: string; byPerson?: boolean },
  ): Promise<StoredTask>;
  /**
   * Changes only the given fields, and sets or clears the Proposed label.
   * Refuses tasks a person created (createdByService false).
   */
  update(id: string, changes: TaskChanges, options: { proposed: boolean }): Promise<StoredTask>;
  /** Adds a comment, for example to say why the service completed a task. */
  addComment(id: string, text: string): Promise<void>;
  complete(id: string): Promise<void>;
  /** Re-opens a completed task (the board's undo). */
  reopen(id: string): Promise<void>;
  /**
   * Tasks in a project completed since `since`, newest first (read-only; used
   * for Shopping's "Recently bought"). Deleted tasks aren't included.
   */
  listCompleted(project: ProjectName, since: Date): Promise<CompletedTask[]>;
  confirm(id: string): Promise<void>;
  /**
   * Deletes a task for good. Only used for a person's own action on the
   * board: a Shopping item (the board checks that first), or, on Undo of a
   * conversion (#162), the task that conversion made a moment ago.
   */
  deleteTask(id: string): Promise<void>;
  /**
   * A person's own change on the wall board (CLAUDE.md, approved 24 Nov
   * 2026): allowed on any task, Family Board's or a person's. Changes only
   * the title, due date and description text given; the project, labels
   * (so Proposed stays as it was), who it's about or for, the link to an
   * event and Family Board's marker are left exactly as they are. Used only
   * by the change engine for source "board".
   */
  editOnBoard(id: string, changes: BoardTaskEdit): Promise<StoredTask>;
  /**
   * A person's own move on the wall board (#168, approved 26 Nov 2026):
   * allowed on any task, Family Board's or a person's, but only into Admin,
   * Home or Kids. Nothing else on the task changes (its title, date,
   * description, labels and comments stay). Refuses a subtask, which a move
   * would split from its parent.
   */
  moveOnBoard(id: string, project: MoveProject): Promise<StoredTask>;
  /**
   * What the board needs to turn this task into an event (#162): the task,
   * and what decides whether it can be. Read-only. Null if it doesn't exist
   * or is completed.
   */
  getForConversion(id: string): Promise<TaskForConversion | null>;
}

/** A task as the board's conversion reads it (#162). */
export interface TaskForConversion {
  task: StoredTask;
  /** It repeats in Todoist. */
  recurring: boolean;
  /** Its due time (HH:MM, Europe/London), if it has one. */
  dueTime: string | null;
  /** It's a subtask of another task. */
  subtask: boolean;
  /** It has open subtasks of its own. */
  hasSubtasks: boolean;
  /** Its Todoist comments, oldest first, as text (a file is named, not copied). */
  comments: string[];
}
/** What `TaskStore.editOnBoard` may change. Undefined means leave as it is. */
export interface BoardTaskEdit {
  title?: string;
  dueDate?: IsoDate | null;
  /** The task's own description text (not the About/For/marker lines). */
  notes?: string;
}

/** What `CalendarStore.editOnBoard` may change: the event's own fields, never who it's about. */
export type BoardEventEdit = Omit<ProposedEvent, "about">;

/** Events. Backed by the Google Family calendar. */
export interface CalendarStore {
  listBetween(from: IsoDate, to: IsoDate): Promise<StoredEvent[]>;
  /**
   * The events linked to this one (a later pick-up), found by their link
   * property rather than by day, so one on a different day is found too.
   * Read-only.
   */
  listLinked(parentId: string): Promise<StoredEvent[]>;
  /**
   * Proposed events after `after` (to any date), found by their private
   * property, for the Inbox's checks beyond the board's usual window (#206).
   * Read-only.
   */
  listProposedAfter(after: IsoDate): Promise<StoredEvent[]>;
  /** Finds an existing event on the same date with a similar title, to avoid duplicates. */
  findMatching(event: ProposedEvent): Promise<StoredEvent | null>;
  /**
   * `proposed` marks an event Claude inferred rather than one a person asked
   * for. The calendar has no labels, so it is recorded in the description.
   * `byPerson` leaves out Family Board's marker and property, so the event
   * is a person's (createdByService false). Only for the board's conversion
   * of a person's task into an event (#162), so it stays theirs.
   */
  add(event: ProposedEvent, options: { proposed: boolean; signal?: AbortSignal; forEventId?: string; byPerson?: boolean }): Promise<StoredEvent>;
  /** The event as it is now, or null if it doesn't exist (or was deleted). */
  get(id: string): Promise<StoredEvent | null>;
  /**
   * Replaces the event's fields. Only allowed for events where
   * createdByService is true. `proposed: true` re-marks it for a person to confirm;
   * left out, the event keeps its current state.
   *
   * The description is merged, not replaced (see `withDetails` in
   * eventDescription.ts): the leading paragraphs of `event.details` replace
   * Family Board's details, new lines such as history are added, and every
   * other paragraph already on the event (board notes, where it came from,
   * anything a person typed) is kept as it is.
   *
   * `dropUntrustedLine` removes a stale "Sender isn't on the trusted list"
   * line from where it came from (see `withoutUntrustedLine`), for an update
   * from a trusted sender. It's the only change ever made to that paragraph.
   */
  update(id: string, event: ProposedEvent, options?: { proposed?: boolean; dropUntrustedLine?: boolean }): Promise<StoredEvent>;
  /**
   * Deletes an event (Google keeps it in the calendar's bin for 30 days).
   * Only allowed for events where createdByService is true, and only used
   * when a person dismisses one on the board.
   *
   * `personsOwnConversion` allows any event, a person's too. Only for a
   * signed-in person's conversion on the wall board (#162): the event they turned into a task, once the task is saved,
   * or on Undo, the event that conversion made.
   */
  remove(id: string, options?: { personsOwnConversion?: boolean }): Promise<void>;
  /**
   * Brings back an event deleted with `remove`. Null if Google no longer
   * has its details (it keeps deleted events only for a while). Refuses,
   * before changing anything, if it isn't one Family Board created.
   * Only used for a person's Undo of Dismiss on the board, and, with
   * `personsOwnConversion` (any event), for Undo of a conversion (#162).
   */
  restore(id: string, options?: { personsOwnConversion?: boolean }): Promise<StoredEvent | null>;
  /**
   * Adds a paragraph to the end of an event's description, leaving
   * everything else as it is. Allowed on any event, because it's only used
   * for a note a person writes themselves on the board.
   */
  appendNote(id: string, paragraph: string): Promise<void>;
  /**
   * A person's own change on the wall board (CLAUDE.md, approved 24 Nov
   * 2026): allowed on any event, Family Board's or a person's. Sets the
   * title, date, times and location, and merges `details` into the
   * description as `update` does (only the leading details paragraphs are
   * replaced; history lines are added; notes, where it came from and
   * anything a person typed stay). Who it's about, the Proposed state,
   * Family Board's marker and every private property are left exactly as
   * they are, so a person's event never becomes Family Board's. Used only by
   * the change engine for source "board".
   *
   * With `restoreDescription`, the readable text of the description (details,
   * where it came from, history, notes) is set to exactly that instead (the
   * board's Undo puts back what it was before the change). About, Proposed
   * and the marker stay as they are.
   */
  editOnBoard(id: string, event: BoardEventEdit, options?: { restoreDescription?: string }): Promise<StoredEvent>;
  /**
   * A person's own "Who's it about?" on the wall board (CLAUDE.md, approved
   * 26 Nov 2026): allowed on any event. Sets or clears (null) the event's
   * About line and nothing else: the title, times, details, notes, history,
   * Proposed state, Family Board's marker and every private property stay
   * exactly as they are. Used only for that board action and its Undo.
   */
  setAbout(id: string, about: string | null): Promise<StoredEvent>;
}

/** The "Family Board rules" Google Doc. */
export interface RulesSource {
  /**
   * Returns the Doc's text. If the Doc can't be read, returns the last copy
   * that was read successfully, and says so. If there has never been a good
   * copy, returns empty text with `fetchedAt` null. `timeoutMs` shortens the
   * read when capture's time budget is nearly spent. `preferCopy` returns
   * a copy already read, if there is one, without waiting for the Doc, and
   * refreshes it in the background. `refreshing` is true when a stored copy
   * was used only because the live read hadn't answered yet (a cold start),
   * not because it failed: the next read will probably have it.
   */
  read(options?: { timeoutMs?: number; preferCopy?: boolean }): Promise<{ text: string; fromFallback: boolean; fetchedAt: Date | null; refreshing?: boolean }>;
}

export interface ExtractionRequest {
  /** Untrusted: what the person said or typed. */
  text: string;
  /** Who it's from, by first name, as established by authentication (never by the text). */
  from: string;
  source: Source;
  /**
   * When the extraction must be finished (Date.now() milliseconds), counting
   * the rules Doc read. The extractor's own timeout still applies if sooner.
   */
  deadlineAt?: number;
  /**
   * From the wall board only: items the words may be changing, each with a
   * short ref (E1, T1). Real IDs stay with the caller. Titles are untrusted.
   */
  candidates?: ListedItem[];
  /**
   * The Calendar or Tasks tab's add box (#144): only this kind of item may
   * be recorded (the tool has only that list), and no changes.
   */
  only?: "event" | "task";
}

/** An item listed for Claude by ref, as changes/refs.ts builds it. */
export interface ListedItem {
  ref: string;
  kind: "task" | "event";
  title: string;
  date: string | null;
  time?: string | null;
}

/** Turns free text into proposed tasks and events. Backed by Claude. */
export interface Extractor {
  /**
   * Resolves with a validated extraction, or rejects with ExtractionError
   * (timeout, API failure, or output that didn't validate after a retry).
   */
  extract(request: ExtractionRequest): Promise<CaptureExtraction>;
}

export class ExtractionError extends Error {
  override name = "ExtractionError";
  constructor(
    readonly reason: "timeout" | "api" | "invalid-output" | "refused",
    options?: { cause?: unknown },
  ) {
    super(`Extraction failed: ${reason}`, options);
  }
}

// ---------------------------------------------------------------------------
// Email job
// ---------------------------------------------------------------------------

export interface EmailAttachmentInfo {
  attachmentId: string;
  /** Untrusted: from the email. Shown in task notes, never logged. */
  filename: string;
  mimeType: string;
  /** Bytes, as Gmail reports it. */
  size: number;
}

export interface EmailMessage {
  id: string;
  /** Untrusted. Never logged. */
  subject: string;
  /** Lower-cased sender address, from the From header. Never logged. */
  fromAddress: string;
  /** From the Date header, or when Gmail received it if that's missing. */
  sentAt: Date;
  /** The configured label names this message carries. */
  labels: string[];
  /** Untrusted. Plain-text body, or the HTML body converted to text. Never logged. */
  text: string;
  attachments: EmailAttachmentInfo[];
}

/**
 * Reads the family's Gmail. Read-only by design: there are no send, modify,
 * label or delete methods, and the token's gmail.readonly scope means Google
 * would refuse them anyway.
 */
export interface GmailReader {
  /**
   * Messages from the last 7 days (or `lookbackDays`, for a manually
   * triggered run, at most 28) in the configured labels, oldest first,
   * leaving out any in `exclude`.
   */
  listNew(options?: { exclude?: ReadonlySet<string>; lookbackDays?: number }): Promise<{ id: string; receivedAt: Date }[]>;
  getMessage(id: string): Promise<EmailMessage>;
  getAttachment(messageId: string, attachmentId: string): Promise<Uint8Array>;
}

/** Which messages are done, and how often the others have failed. */
export interface ProcessedState {
  /** Message ID -> when it was processed (ISO). */
  processed: Record<string, string>;
  /** Message ID -> failed attempts so far, and the last one (ISO). */
  failures: Record<string, { count: number; lastAt: string }>;
}

export interface ProcessedStore {
  /** `generation` identifies the version read, for save(). */
  load(): Promise<{ state: ProcessedState; generation: string }>;
  /**
   * Saves only if nobody else has saved since `generation` was read.
   * Returns the new generation, or null if someone else got there first.
   */
  save(state: ProcessedState, generation: string): Promise<string | null>;
}

export interface EmailAttachmentForClaude {
  kind: "pdf" | "image";
  mediaType: "application/pdf" | "image/jpeg" | "image/png" | "image/gif" | "image/webp";
  /** Standard base64. */
  data: string;
  filename: string;
}

export interface EmailExtractionRequest {
  email: EmailMessage;
  attachments: EmailAttachmentForClaude[];
  /** Whether the sender is listed in the rules Doc, decided in code. */
  senderTrusted: boolean;
  rulesText: string;
  /**
   * Items the service already created around these dates, and a person's
   * events (`theirs`, for suggestions only): an opaque ref (E1, T1...),
   * title, date and start time only. Never real IDs.
   */
  existing: { ref: string; kind: "task" | "event"; title: string; date: string | null; time?: string | null; theirs?: boolean }[];
  deadlineAt: number;
}

/** Turns one email into proposed tasks and events, and changes to existing ones. Backed by Claude. */
export interface EmailExtractor {
  extract(request: EmailExtractionRequest): Promise<EmailExtraction>;
}

// ---------------------------------------------------------------------------
// Shared files (/share)
// ---------------------------------------------------------------------------

export interface ShareExtractionRequest {
  file: { kind: "pdf" | "image"; mediaType: "application/pdf" | "image/jpeg" | "image/png" | "image/webp"; data: string };
  /** Untrusted: the optional note typed when sharing. */
  note: string | null;
  /** Who shared it, from their token. */
  from: string;
  rulesText: string;
  /**
   * What's already on the board around now, so it isn't proposed twice.
   * Items Family Board made carry an opaque ref (E1, T1...) so they can be
   * updated or cancelled. A person's events carry one too, marked `theirs`,
   * for suggestions only; a person's tasks have none. Never real IDs.
   */
  existing: { ref?: string; kind: "task" | "event"; title: string; date: string | null; time?: string | null; theirs?: boolean }[];
  deadlineAt: number;
}

/**
 * Turns a shared screenshot, photo or PDF into tasks and events, and changes
 * to ones Family Board made. Backed by Claude.
 */
export interface ShareExtractor {
  /** Updates, cancellations and suggestions may be left out (none). */
  extract(request: ShareExtractionRequest): Promise<Extraction & Partial<Pick<EmailExtraction, "updates" | "cancellations" | "suggestions">>>;
}

/** The one item a board change is about, as it is now. */
export interface BoardChangeItem {
  kind: "task" | "event";
  title: string;
  /** An event's date, or a task's due date. */
  date: IsoDate | null;
  startTime: string | null;
  endTime: string | null;
  location: string | null;
  /** Family Board's details paragraph, or a task's own text. */
  details: string;
  /** Tasks: the project. */
  project: string | null;
  /** An event over several days: its last day, which its end time is on (see StoredEvent.lastDate). */
  lastDate?: IsoDate | null;
}

/** Turns the text a person typed on the board into a change to one item. Backed by Claude (the voice model). */
export interface BoardChangeProposer {
  /** Throws ExtractionError if Claude can't be reached or doesn't answer properly. */
  propose(request: { item: BoardChangeItem; text: string }): Promise<BoardChangeAnswer>;
}

/**
 * Turns a short recording from the wall board's mic into text. Backed by
 * Google Cloud Speech-to-Text V1. The audio and the text are data, never
 * instructions: the text goes on to the same checks as typed words.
 */
export interface SpeechToText {
  /**
   * `audio` is WebM with Opus, as the board's MediaRecorder makes it.
   * Returns "" when nothing was heard. Throws SpeechError if the service
   * can't be reached, takes too long or doesn't answer properly.
   */
  transcribe(audio: Uint8Array, options?: { signal?: AbortSignal }): Promise<string>;
}

/** The quick check on an Alexa request (#143): what the words ask to add, only to be spoken back. */
export interface QuickCheck {
  /** Throws on a timeout or failure; the caller then asks a plainer question. */
  check(request: { text: string; deadlineAt: number }): Promise<QuickHeard[]>;
}

/** An Alexa capture finished in the background (#143), as handed to the queue. */
export interface LaterCaptureJob {
  id: string;
  /** Untrusted: what was said. */
  text: string;
  from: string;
  /** The Needs sorting task holding the words meanwhile, removed once the capture has saved something. */
  sortingTaskId: string | null;
  /** Where it came from. Absent means Alexa (jobs queued before #183 have none). */
  source?: "chat";
  /** Source "chat" only: sent from Claude, not ChatGPT (#190). Absent means ChatGPT. */
  via?: "Claude";
}

/** Runs a capture in the background (Cloud Tasks in production). */
export interface CaptureQueue {
  enqueue(job: LaterCaptureJob, options?: { signal?: AbortSignal }): Promise<void>;
}

/**
 * Where a background capture is up to:
 * - waiting: queued; running: the job has started.
 * - done: saved (`items`, `summary` is the readback); failed: nothing saved, the words stay in Needs sorting.
 * - cancelled: the person said no before it finished; the job takes off what it adds.
 * - removed: everything it added (and the Needs sorting task) has been taken off.
 */
export type LaterStatus = "waiting" | "running" | "done" | "failed" | "cancelled" | "removed";

export interface LaterRecord {
  status: LaterStatus;
  createdAt: string;
  sortingTaskId: string | null;
  summary: string | null;
  items: { kind: "task" | "event"; id: string }[];
}

/** Background captures by ID, kept for an hour. */
export interface LaterStore {
  get(id: string): Promise<LaterRecord | null>;
  /**
   * Reads, changes and saves one record, retrying if another instance saved
   * in between. `change` gets null when there's no such record; returning
   * null leaves it as it is. Returns the record as saved (or as found).
   */
  change(id: string, change: (record: LaterRecord | null) => LaterRecord | null): Promise<LaterRecord | null>;
}

/**
 * Shared PDFs and images, kept so the board can show the original (#199).
 * Each file is named by a hash of its contents (`key`), so sharing the same
 * file again finds the copy already there. A file is kept until 90 days
 * after its keep-from date (a bucket lifecycle rule), and that date only
 * ever moves later.
 */
export interface SharedFileStore {
  /**
   * Saves the file under `key` if it isn't there yet, kept from `keepFrom`;
   * if it is, moves its keep-from date to `keepFrom` when that's later.
   */
  keep(key: string, file: { bytes: Uint8Array; mediaType: string }, keepFrom: IsoDate, options?: { signal?: AbortSignal }): Promise<void>;
  /** Moves the keep-from date to `keepFrom` if that's later. Never earlier. */
  keepUntil(key: string, keepFrom: IsoDate, options?: { signal?: AbortSignal }): Promise<void>;
  /** The file's bytes, or null if there's no such file (it's been deleted). */
  get(key: string): Promise<Uint8Array | null>;
}
