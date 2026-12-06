import { NAV_SCRIPT } from "../src/board/nav.js";
import type Anthropic from "@anthropic-ai/sdk";
import type { CaptureExtraction, Extraction, IsoDate, ProposedEvent, ProposedTask } from "../src/domain/types.js";
import { build, parse, withDetails, withoutCheck, withoutCheckText, withoutUntrustedLine } from "../src/integrations/eventDescription.js";
import type {
  BoardEventEdit,
  BoardTaskEdit,
  CalendarStore,
  Extractor,
  RulesSource,
  SharedFileStore,
  SpeechToText,
  StoredEvent,
  StoredTask,
  TaskChanges,
  TaskStore,
  MoveProject,
} from "../src/integrations/types.js";
import { isMoveProject } from "../src/integrations/types.js";

/** A fresh "last changed" stamp for each write, like the real stores' updated_at. */
let stamps = 0;
export const nextStamp = (): string => `2026-11-24T00:00:${String(++stamps % 60).padStart(2, "0")}.${String(stamps).padStart(3, "0")}Z`;

/** Creation times that go up by a second each time, so "oldest first" is testable. */
let created = Date.parse("2026-11-01T00:00:00Z");
function fakeCreatedAt(): string {
  created += 1000;
  return new Date(created).toISOString();
}

/** In-memory Todoist. Refuses to change tasks a person made, like the real store. */
export class FakeTaskStore implements TaskStore {
  tasks: StoredTask[] = [];
  comments: { id: string; text: string }[] = [];
  failWith: Error | null = null;

  async add(task: ProposedTask, options: { proposed: boolean; signal?: AbortSignal; forEventId?: string; byPerson?: boolean }): Promise<StoredTask> {
    if (this.failWith) throw this.failWith;
    const stored: StoredTask = {
      title: task.title, dueDate: task.dueDate, project: task.project, about: task.about,
      assignee: task.assignee, notes: task.notes,
      id: `t${this.tasks.length + 1}`, completed: false, proposed: options.proposed,
      createdByService: !options.byPerson, forEventId: options.forEventId ?? null, createdAt: fakeCreatedAt(), updatedAt: nextStamp(),
    };
    this.tasks.push(stored);
    return stored;
  }
  /** A task a person added in Todoist. */
  addByPerson(task: ProposedTask): StoredTask {
    const stored: StoredTask = { ...task, id: `p${this.tasks.length + 1}`, completed: false, proposed: false, createdByService: false, forEventId: null, createdAt: fakeCreatedAt() };
    this.tasks.push(stored);
    return stored;
  }
  async get(id: string) {
    const t = this.tasks.find((x) => x.id === id && !x.completed);
    return t ? { ...t } : null;
  }
  async update(id: string, changes: TaskChanges, options: { proposed: boolean }) {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) throw new Error("not found");
    if (!t.createdByService) throw new Error("Refusing to change a task a person created");
    Object.assign(t, changes, { proposed: options.proposed, updatedAt: nextStamp() });
    if (!options.proposed) t.notes = withoutCheckText(t.notes);
    return { ...t };
  }
  /** Like the real store: any task, only these fields; Proposed and the marker stay as they are. */
  edits: string[] = [];
  async editOnBoard(id: string, changes: BoardTaskEdit) {
    const t = this.tasks.find((x) => x.id === id && !x.completed);
    if (!t) throw new Error("not found");
    if (changes.title !== undefined) t.title = changes.title;
    if (changes.dueDate !== undefined) t.dueDate = changes.dueDate;
    if (changes.notes !== undefined) t.notes = changes.notes;
    t.updatedAt = nextStamp();
    this.edits.push(id);
    return { ...t };
  }
  /** Like the real store: any open task, only into Admin, Home or Kids; nothing else changes. */
  moves: { id: string; project: string }[] = [];
  async moveOnBoard(id: string, project: MoveProject) {
    if (!isMoveProject(project)) throw new Error("refusing to move to " + project);
    const t = this.tasks.find((x) => x.id === id && !x.completed);
    if (!t) throw new Error("not found");
    t.project = project;
    t.updatedAt = nextStamp();
    this.moves.push({ id, project });
    return { ...t };
  }
  async addComment(id: string, text: string) {
    if (this.failComment) throw this.failComment;
    this.comments.push({ id, text });
  }
  failComment: Error | null = null;
  /** For getForConversion: set by tests. */
  recurring = new Set<string>();
  dueTimes: Record<string, string> = {};
  /** Subtask ID -> its parent's. */
  parents: Record<string, string> = {};
  async getForConversion(id: string) {
    const task = await this.get(id);
    if (!task) return null;
    return {
      task,
      recurring: this.recurring.has(id),
      dueTime: this.dueTimes[id] ?? null,
      subtask: Boolean(this.parents[id]),
      hasSubtasks: Object.entries(this.parents).some(([child, parent]) => parent === id && this.tasks.some((t) => t.id === child && !t.completed)),
      comments: this.comments.filter((c) => c.id === id).map((c) => c.text),
    };
  }
  async listOpen() {
    return this.tasks.filter((t) => !t.completed).map((t) => ({ ...t }));
  }
  async listDueBetween(from: IsoDate, to: IsoDate) {
    return this.tasks.filter((t) => t.dueDate && t.dueDate >= from && t.dueDate <= to);
  }
  failComplete: Error | null = null;
  async complete(id: string) {
    if (this.failComplete) throw this.failComplete;
    this.tasks.find((t) => t.id === id)!.completed = true;
  }
  async reopen(id: string) {
    this.tasks.find((t) => t.id === id)!.completed = false;
  }
  /** When tasks were ticked off, for listCompleted (set by tests). */
  completedAt: Record<string, string> = {};
  async listCompleted(project: string, since: Date) {
    if (this.failWith) throw this.failWith;
    return this.tasks
      .filter((t) => t.completed && t.project === project && this.completedAt[t.id] && Date.parse(this.completedAt[t.id]!) >= since.getTime())
      .map((t) => ({ id: t.id, title: t.title, completedAt: this.completedAt[t.id]! }))
      .sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  }
  async confirm(id: string) {
    const t = this.tasks.find((x) => x.id === id)!;
    t.proposed = false;
    t.notes = withoutCheckText(t.notes);
    t.updatedAt = nextStamp();
  }
  /** Deleted tasks, for tests to check. */
  deleted: string[] = [];
  async deleteTask(id: string) {
    if (!this.tasks.some((t) => t.id === id)) throw new Error("not found");
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.deleted.push(id);
  }
}

/** In-memory Google calendar. Refuses to change events a person made, like the real store. */
export class FakeCalendarStore implements CalendarStore {
  events: StoredEvent[] = [];
  failWith: Error | null = null;

  async add(event: ProposedEvent, options: { proposed: boolean; signal?: AbortSignal; forEventId?: string; byPerson?: boolean }): Promise<StoredEvent> {
    if (this.failWith) throw this.failWith;
    const stored: StoredEvent = {
      title: event.title, date: event.date, startTime: event.startTime, endTime: event.endTime,
      ...(event.lastDate && event.lastDate > event.date ? { lastDate: event.lastDate } : {}),
      location: event.location, about: event.about, details: event.details,
      id: `e${this.events.length + 1}`, proposed: options.proposed, createdByService: !options.byPerson, createdAt: fakeCreatedAt(), updatedAt: nextStamp(),
      ...(options.forEventId ? { forEventId: options.forEventId } : {}),
    };
    this.events.push(stored);
    return stored;
  }
  /** An event a person added in Google Calendar. */
  addByPerson(event: ProposedEvent): StoredEvent {
    const stored: StoredEvent = { ...event, id: `pe${this.events.length + 1}`, proposed: false, createdByService: false, createdAt: fakeCreatedAt() };
    this.events.push(stored);
    return stored;
  }
  async get(id: string) {
    const e = this.events.find((x) => x.id === id);
    return e ? { ...e } : null;
  }
  async listBetween(from: IsoDate, to: IsoDate) {
    return this.events.filter((e) => e.date >= from && e.date <= to).map((e) => ({ ...e }));
  }
  async listLinked(parentId: string) {
    return this.events.filter((e) => e.forEventId === parentId).map((e) => ({ ...e }));
  }
  async listProposedAfter(after: IsoDate) {
    return this.events.filter((e) => e.date > after && e.proposed).map((e) => ({ ...e }));
  }
  async findMatching(event: ProposedEvent) {
    return this.events.find((e) => e.date === event.date && e.title === event.title) ?? null;
  }
  /** Deleted events, for tests to check. */
  removed: string[] = [];
  failRemove: Error | null = null;
  async remove(id: string, options: { personsOwnConversion?: boolean } = {}) {
    if (this.failRemove) throw this.failRemove;
    const e = this.events.find((x) => x.id === id);
    if (!e) throw new Error("not found");
    if (!e.createdByService && !options.personsOwnConversion) throw new Error("Refusing to delete an event a person created");
    this.events = this.events.filter((x) => x.id !== id);
    this.removed.push(id);
    this.bin.push(e);
  }
  /** Google's bin: what remove took out. */
  bin: StoredEvent[] = [];
  async restore(id: string, options: { personsOwnConversion?: boolean } = {}) {
    const e = this.bin.find((x) => x.id === id);
    if (!e) return null;
    if (!e.createdByService && !options.personsOwnConversion) throw new Error("Refusing to restore an event a person created");
    this.bin = this.bin.filter((x) => x !== e);
    this.events.push(e);
    return { ...e };
  }
  async update(id: string, event: ProposedEvent, options: { proposed?: boolean; dropUntrustedLine?: boolean } = {}) {
    const i = this.events.findIndex((e) => e.id === id);
    if (i < 0) throw new Error("not found");
    if (!this.events[i]!.createdByService) throw new Error("Refusing to change an event a person created");
    // Like the real store: merges the details into the description as it is now.
    const current = this.events[i]!;
    const withNew = withDetails(parse(current.details), event.details);
    const merged = options.proposed === false ? withoutCheck(withNew) : withNew;
    const details = build(options.dropUntrustedLine ? withoutUntrustedLine(merged) : merged);
    this.events[i] = { ...current, ...event, details, proposed: options.proposed ?? current.proposed, updatedAt: nextStamp() };
    return { ...this.events[i]! };
  }
  /** Like the real store: any event; who it's about, Proposed and the marker stay as they are. */
  edits: string[] = [];
  async editOnBoard(id: string, event: BoardEventEdit, options: { restoreDescription?: string } = {}) {
    const i = this.events.findIndex((e) => e.id === id);
    if (i < 0) throw new Error("not found");
    const current = this.events[i]!;
    const details = options.restoreDescription ?? build(withDetails(parse(current.details), event.details));
    this.events[i] = { ...current, ...event, about: current.about, details, updatedAt: nextStamp() };
    this.edits.push(id);
    return { ...this.events[i]! };
  }
  /** Like the real store: any event; only the About line changes. */
  aboutSets: string[] = [];
  async setAbout(id: string, about: string | null) {
    const e = this.events.find((x) => x.id === id);
    if (!e) throw new Error("not found");
    e.about = about;
    e.updatedAt = nextStamp();
    this.aboutSets.push(id);
    return { ...e };
  }
  /** Like the real store: allowed on any event, and changes only the details. */
  async appendNote(id: string, paragraph: string) {
    const e = this.events.find((x) => x.id === id);
    if (!e) throw new Error("not found");
    e.details = [e.details.trim(), paragraph.trim()].filter(Boolean).join("\n\n");
    e.updatedAt = nextStamp();
  }
}

export class FakeExtractor implements Extractor {
  calls = 0;
  constructor(private readonly result: Extraction | Error) {}
  async extract(): Promise<Extraction> {
    this.calls++;
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
}

export const fixedRules = (text: string): RulesSource => ({
  read: async () => ({ text, fromFallback: false, fetchedAt: new Date() }),
});

export function task(overrides: Partial<Extraction["tasks"][number]> = {}): Extraction["tasks"][number] {
  return { title: "Swimming kit", dueDate: null, project: "Kids", about: null, assignee: null, notes: "", inferred: false, assumed: null, rule: null, forEvent: null, ...overrides };
}

export function event(overrides: Partial<Extraction["events"][number]> = {}): Extraction["events"][number] {
  return { title: "PE day", date: "2026-11-27", startTime: null, endTime: null, location: null, about: null, details: "", inferred: false, assumed: null, ...overrides };
}

export function extraction(overrides: Partial<CaptureExtraction> = {}): CaptureExtraction {
  return { events: [], tasks: [], summary: "", informationOnly: false, ...overrides };
}

/** A Claude response that calls the capture tool with the given input. */
export function toolResponse(input: unknown): Anthropic.Message {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    stop_reason: "tool_use",
    stop_sequence: null,
    content: [{ type: "tool_use", id: "toolu_test", name: "record_capture", input }],
    usage: { input_tokens: 100, output_tokens: 50 },
  } as unknown as Anthropic.Message;
}

/** Monday 23 November 2026, 09:00 in London (GMT). */
export const MONDAY_MORNING = new Date("2026-11-23T09:00:00Z");

/** Speech-to-text for tests: answers with the given text, or throws the given error. Records only the clip sizes. */
export class FakeSpeechToText implements SpeechToText {
  calls: number[] = [];
  constructor(public answer: string | Error = "add loo roll") {}

  async transcribe(audio: Uint8Array): Promise<string> {
    this.calls.push(audio.byteLength);
    if (this.answer instanceof Error) throw this.answer;
    return this.answer;
  }
}

/**
 * A page without the tap feedback every page has (NAV_SCRIPT), which only
 * adds to it: for checking a page needs no script of its own to work.
 */
export function withoutTapFeedback(html: string): string {
  return html.replace(/<script nonce="[^"]*">([\s\S]*?)<\/script>/g, (tag, code: string) => (code === NAV_SCRIPT ? "" : tag));
}

/** Kept shared files for tests (#199), in memory, with each file's keep-from date. Only ever moves it later, like GCS's Custom-Time. */
export class FakeSharedFileStore implements SharedFileStore {
  files = new Map<string, { bytes: Uint8Array; mediaType: string; keepFrom: string }>();
  uploads = 0;
  fail: Error | null = null;
  getFails: Error | null = null;

  async keep(key: string, file: { bytes: Uint8Array; mediaType: string }, keepFrom: string): Promise<void> {
    if (this.fail) throw this.fail;
    const found = this.files.get(key);
    if (found) {
      if (keepFrom > found.keepFrom) found.keepFrom = keepFrom;
      return;
    }
    this.uploads++;
    this.files.set(key, { bytes: new Uint8Array(file.bytes), mediaType: file.mediaType, keepFrom });
  }

  async keepUntil(key: string, keepFrom: string): Promise<void> {
    if (this.fail) throw this.fail;
    const found = this.files.get(key);
    if (found && keepFrom > found.keepFrom) found.keepFrom = keepFrom;
  }

  async get(key: string): Promise<Uint8Array | null> {
    if (this.getFails) throw this.getFails;
    return this.files.get(key)?.bytes ?? null;
  }
}
