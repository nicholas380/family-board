import { z } from "zod";
import type { IsoDate, ProposedTask } from "../domain/types.js";
import { abortable, withTimeout } from "../abort.js";
import { CHECK_PREFIX, withoutCheckText } from "./eventDescription.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";
import { localNow } from "../time.js";
import {
  type AttemptFailure,
  isRetryableStatus,
  type RetryPolicy,
  retryAfterMs,
  type Sleep,
  withReadRetries,
} from "./retry.js";
import {
  CREATED_BY_MARKER,
  isMoveProject,
  PROJECTS,
  PROPOSED_LABEL,
  type BoardTaskEdit,
  type CompletedTask,
  type TaskForConversion,
  type MoveProject,
  type ProjectName,
  type StoredTask,
  type TaskChanges,
  type TaskStore,
} from "./types.js";

/**
 * Tasks and shopping in Todoist, through its REST API (v1).
 * https://developer.todoist.com/api/v1/
 *
 * Projects and the "Proposed" label are looked up by name, never by ID, so
 * they can be recreated or renamed in Todoist without a code change.
 */

const API = "https://api.todoist.com/api/v1";
const REQUEST_TIMEOUT_MS = 3000;

const PageSchema = <T extends z.ZodTypeAny>(item: T) =>
  z.object({ results: z.array(item), next_cursor: z.string().nullable() });

const ProjectSchema = z.object({ id: z.string(), name: z.string() });
const LabelSchema = z.object({ id: z.string(), name: z.string() });
const TaskSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  content: z.string(),
  description: z.string().default(""),
  labels: z.array(z.string()).default([]),
  checked: z.boolean().default(false),
  parent_id: z.string().nullable().optional(),
  due: z.object({ date: z.string(), is_recurring: z.boolean().optional() }).nullable().optional(),
  added_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
});
type ApiTask = z.infer<typeof TaskSchema>;
const CommentSchema = z.object({
  content: z.string().default(""),
  file_attachment: z.object({ file_name: z.string().nullish() }).nullish(),
  posted_at: z.string().nullish(),
});
/** GET /tasks/completed/by_completion_date: completed items, paged. */
const CompletedPageSchema = z.object({
  items: z.array(z.object({ id: z.string(), content: z.string(), completed_at: z.string() })),
  next_cursor: z.string().nullable().optional(),
});

export class TodoistError extends Error {
  override name = "TodoistError";
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

interface Lookup {
  projectIdByName: Map<string, string>;
  projectNameById: Map<string, string>;
  proposedLabel: string;
}

export interface TodoistOptions {
  token: string;
  fetch?: typeof fetch;
  log?: Logger;
  /** How reads are retried. Tests pass short delays. */
  retryPolicy?: RetryPolicy;
  sleep?: Sleep;
  /** The family's timezone, for a due time Todoist gives in UTC. Europe/London if left out. */
  timeZone?: string;
}

const key = (name: string) => name.trim().toLowerCase();

/** Lines the service adds to a task's description, so they can be read back. */
const ABOUT = "About: ";
const FOR = "For: ";
const FOR_EVENT = "For event: ";

export class TodoistTaskStore implements TaskStore {
  private readonly token: string;
  private readonly fetch: typeof fetch;
  private readonly log: Logger;
  private readonly retryPolicy: RetryPolicy | undefined;
  private readonly sleep: Sleep | undefined;
  private readonly timeZone: string;
  private lookup: Promise<Lookup> | null = null;

  constructor(options: TodoistOptions) {
    this.token = options.token;
    this.fetch = options.fetch ?? fetch;
    this.log = options.log ?? defaultLog;
    this.retryPolicy = options.retryPolicy;
    this.sleep = options.sleep;
    this.timeZone = options.timeZone ?? "Europe/London";
  }

  /** Looks up the projects and label, once. If it fails (Todoist down), the next call tries again. */
  init(): Promise<Lookup> {
    return this.loadOnce(false);
  }

  /**
   * init(), called at startup before anyone is waiting. A new instance is
   * often slow for its first few seconds, and the next request tries again,
   * so a failure here is logged as a warning, not an error.
   */
  async warmUp(): Promise<void> {
    await this.loadOnce(true);
  }

  private loadOnce(quiet: boolean): Promise<Lookup> {
    this.lookup ??= this.loadLookup(quiet).catch((err: unknown) => {
      this.lookup = null;
      throw err;
    });
    return this.lookup;
  }

  private async loadLookup(quiet: boolean): Promise<Lookup> {
    const [projects, labels] = await Promise.all([
      this.getAll("/projects", ProjectSchema, quiet),
      this.getAll("/labels", LabelSchema, quiet),
    ]);
    const projectIdByName = new Map<string, string>();
    const projectNameById = new Map<string, string>();
    for (const wanted of PROJECTS) {
      const found = projects.find((p) => key(p.name) === key(wanted));
      if (found) {
        projectIdByName.set(key(wanted), found.id);
        projectNameById.set(found.id, wanted);
      }
    }
    const missing = PROJECTS.filter((p) => !projectIdByName.has(key(p)));
    if (missing.length > 0) {
      throw new TodoistError(`Todoist projects not found: ${missing.join(", ")}`);
    }
    const label = labels.find((l) => key(l.name) === key(PROPOSED_LABEL));
    if (!label) {
      // Todoist creates a label when a task first uses its name, so carry on.
      this.log.warn("todoist.label_missing", { label: PROPOSED_LABEL });
    }
    this.log.info("todoist.ready", { projects: projectIdByName.size, labelFound: Boolean(label) });
    return { projectIdByName, projectNameById, proposedLabel: label?.name ?? PROPOSED_LABEL };
  }

  async add(
    task: ProposedTask,
    options: { proposed: boolean; signal?: AbortSignal; forEventId?: string; byPerson?: boolean },
  ): Promise<StoredTask> {
    const lookup = await abortable(this.init(), options.signal);
    const projectId = lookup.projectIdByName.get(key(task.project));
    if (!projectId) throw new TodoistError(`Unknown project: ${task.project}`);

    const body: Record<string, unknown> = {
      content: task.title,
      description: buildDescription(task, options.forEventId, !options.byPerson),
      project_id: projectId,
      labels: options.proposed ? [lookup.proposedLabel] : [],
    };
    if (task.dueDate) body.due_date = task.dueDate;

    const created = TaskSchema.parse(await this.request("POST", "/tasks", body, options.signal));
    return this.toStored(created, lookup);
  }

  async listOpen(): Promise<StoredTask[]> {
    const lookup = await this.init();
    const lists = await Promise.all(
      [...lookup.projectIdByName.values()].map((id) =>
        this.getAll(`/tasks?project_id=${encodeURIComponent(id)}`, TaskSchema),
      ),
    );
    return lists.flat().map((t) => this.toStored(t, lookup));
  }

  async listDueBetween(from: IsoDate, to: IsoDate): Promise<StoredTask[]> {
    const open = await this.listOpen();
    return open.filter((t) => t.dueDate !== null && t.dueDate >= from && t.dueDate <= to);
  }

  async get(id: string): Promise<StoredTask | null> {
    const lookup = await this.init();
    const raw = await this.getRaw(id);
    return raw && !raw.checked ? this.toStored(raw, lookup) : null;
  }

  /**
   * Changes only the given fields and sets or clears the Proposed label,
   * keeping any other labels. Refuses tasks a person created.
   */
  async update(id: string, changes: TaskChanges, options: { proposed: boolean }): Promise<StoredTask> {
    const lookup = await this.init();
    const raw = await this.getRaw(id);
    if (!raw) throw new TodoistError("Task not found", 404);
    const current = this.toStored(raw, lookup);
    if (!current.createdByService) throw new TodoistError("Refusing to change a task a person created");

    const others = raw.labels.filter((l) => key(l) !== key(lookup.proposedLabel));
    const body: Record<string, unknown> = {
      labels: options.proposed ? [...others, lookup.proposedLabel] : others,
    };
    // Keep (confirming it) clears why it needed a check; an update that leaves it Proposed keeps the line.
    if (!options.proposed && changes.notes === undefined && current.notes.includes(CHECK_PREFIX)) {
      changes = { ...changes, notes: withoutCheckText(current.notes) };
    }
    if (changes.title !== undefined) body.content = changes.title;
    if (changes.notes !== undefined || changes.assignee !== undefined) {
      body.description = buildDescription(
        {
          ...current,
          ...(changes.notes !== undefined ? { notes: changes.notes } : {}),
          ...(changes.assignee !== undefined ? { assignee: changes.assignee } : {}),
        },
        current.forEventId ?? undefined,
      );
    }
    if (changes.dueDate !== undefined) {
      if (changes.dueDate) body.due_date = changes.dueDate;
      else body.due_string = "no date";
    }
    const updated = TaskSchema.parse(await this.request("POST", `/tasks/${encodeURIComponent(id)}`, body));
    return this.toStored(updated, lookup);
  }

  /**
   * A person's own change on the board: allowed on any task. Only the title,
   * due date and the task's own description text change; the About, For,
   * "For event" and marker lines stay as they are (a person's task never
   * gains the marker), and the labels aren't sent, so Proposed stays as it was.
   */
  async editOnBoard(id: string, changes: BoardTaskEdit): Promise<StoredTask> {
    const lookup = await this.init();
    const raw = await this.getRaw(id);
    if (!raw) throw new TodoistError("Task not found", 404);
    const body: Record<string, unknown> = {};
    if (changes.title !== undefined) body.content = changes.title;
    if (changes.dueDate !== undefined) {
      if (changes.dueDate) body.due_date = changes.dueDate;
      else body.due_string = "no date";
    }
    if (changes.notes !== undefined) {
      const kept = raw.description.split("\n").filter((l) => isServiceLine(l));
      body.description = [changes.notes.trim(), ...kept].filter(Boolean).join("\n");
    }
    if (Object.keys(body).length === 0) return this.toStored(raw, lookup);
    const updated = TaskSchema.parse(await this.request("POST", `/tasks/${encodeURIComponent(id)}`, body));
    return this.toStored(updated, lookup);
  }

  /**
   * A person's own move on the board (#168): only the project changes,
   * through Todoist's move, so the task keeps its ID, labels, description and
   * comments. Only into Admin, Home or Kids; a subtask is refused.
   */
  async moveOnBoard(id: string, project: MoveProject): Promise<StoredTask> {
    if (!isMoveProject(project)) throw new TodoistError(`Refusing to move a task to ${String(project)}`);
    const lookup = await this.init();
    const projectId = lookup.projectIdByName.get(key(project));
    if (!projectId) throw new TodoistError(`Unknown project: ${project}`);
    const raw = await this.getRaw(id);
    if (!raw) throw new TodoistError("Task not found", 404);
    if (raw.parent_id) throw new TodoistError("Refusing to move a subtask away from its parent");
    if (raw.project_id === projectId) return this.toStored(raw, lookup);
    await this.request("POST", `/tasks/${encodeURIComponent(id)}/move`, { project_id: projectId });
    const moved = await this.getRaw(id);
    if (!moved) throw new TodoistError("Task not found", 404);
    return this.toStored(moved, lookup);
  }

  /** For the board's conversion to an event (#162): read-only. */
  async getForConversion(id: string): Promise<TaskForConversion | null> {
    const lookup = await this.init();
    const raw = await this.getRaw(id);
    if (!raw || raw.checked) return null;
    const [children, comments] = await Promise.all([
      this.getAll(`/tasks?parent_id=${encodeURIComponent(id)}`, TaskSchema),
      this.getAll(`/comments?task_id=${encodeURIComponent(id)}`, CommentSchema),
    ]);
    const due = raw.due?.date ?? "";
    // A due time is "YYYY-MM-DDTHH:MM:SS" (floating) or ends in Z (UTC); either way it's shown in the family's time.
    const at = /T(\d{2}:\d{2})/.exec(due);
    const dueTime = !at ? null : due.endsWith("Z") ? localNow(new Date(due), this.timeZone).time : at[1]!;
    return {
      task: this.toStored(raw, lookup),
      recurring: raw.due?.is_recurring === true,
      dueTime,
      subtask: Boolean(raw.parent_id),
      hasSubtasks: children.some((c) => !c.checked),
      comments: comments
        .sort((a, b) => (a.posted_at ?? "").localeCompare(b.posted_at ?? ""))
        .map((c) => [c.content.trim(), c.file_attachment?.file_name ? `(file: ${c.file_attachment.file_name})` : ""].filter(Boolean).join(" "))
        .filter(Boolean),
    };
  }

  async addComment(id: string, text: string): Promise<void> {
    await this.request("POST", "/comments", { task_id: id, content: text });
  }

  private async getRaw(id: string): Promise<ApiTask | null> {
    try {
      return TaskSchema.parse(await this.request("GET", `/tasks/${encodeURIComponent(id)}`));
    } catch (err) {
      if (err instanceof TodoistError && err.status === 404) return null;
      throw err;
    }
  }

  async reopen(id: string): Promise<void> {
    await this.request("POST", `/tasks/${encodeURIComponent(id)}/reopen`);
  }

  async listCompleted(project: ProjectName, since: Date): Promise<CompletedTask[]> {
    const lookup = await this.init();
    const projectId = lookup.projectIdByName.get(key(project));
    if (!projectId) return [];
    const out: CompletedTask[] = [];
    let cursor: string | null = null;
    // The window is a week or so; a few pages of 200 is far more than a family buys.
    for (let page = 0; page < 5; page++) {
      const query: string = `since=${encodeURIComponent(since.toISOString())}&until=${encodeURIComponent(new Date().toISOString())}` +
        `&project_id=${encodeURIComponent(projectId)}&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const res = CompletedPageSchema.parse(await this.request("GET", `/tasks/completed/by_completion_date?${query}`));
      out.push(...res.items.map((t) => ({ id: t.id, title: t.content, completedAt: t.completed_at })));
      cursor = res.next_cursor ?? null;
      if (!cursor) break;
    }
    return out.sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  }

  async deleteTask(id: string): Promise<void> {
    await this.request("DELETE", `/tasks/${encodeURIComponent(id)}`);
  }

  async complete(id: string): Promise<void> {
    await this.request("POST", `/tasks/${encodeURIComponent(id)}/close`);
  }

  /** Removes the "Proposed" label, keeping any others. */
  async confirm(id: string): Promise<void> {
    const lookup = await this.init();
    const task = TaskSchema.parse(await this.request("GET", `/tasks/${encodeURIComponent(id)}`));
    const labels = task.labels.filter((l) => key(l) !== key(lookup.proposedLabel));
    // Keep clears why it needed a check.
    const description = withoutCheckText(task.description);
    await this.request("POST", `/tasks/${encodeURIComponent(id)}`, { labels, ...(description !== task.description ? { description } : {}) });
  }

  private toStored(t: ApiTask, lookup: Lookup): StoredTask {
    const lines = t.description.split("\n");
    const take = (prefix: string) => lines.find((l) => l.startsWith(prefix))?.slice(prefix.length) ?? null;
    const notes = lines
      .filter((l) => !isServiceLine(l))
      .join("\n")
      .trim();
    return {
      id: t.id,
      title: t.content,
      dueDate: t.due?.date.slice(0, 10) ?? null,
      project: lookup.projectNameById.get(t.project_id) ?? t.project_id,
      about: take(ABOUT),
      assignee: take(FOR),
      notes,
      completed: t.checked,
      proposed: t.labels.some((l) => key(l) === key(lookup.proposedLabel)),
      createdByService: lines.includes(CREATED_BY_MARKER),
      forEventId: take(FOR_EVENT),
      createdAt: t.added_at ?? null,
      updatedAt: t.updated_at ?? null,
    };
  }

  private async getAll<T extends z.ZodTypeAny>(path: string, item: T, quiet = false): Promise<z.infer<T>[]> {
    const results: z.infer<T>[] = [];
    let cursor: string | null = null;
    do {
      const sep = path.includes("?") ? "&" : "?";
      const url = `${path}${sep}limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const page = PageSchema(item).parse(await this.request("GET", url, undefined, undefined, quiet));
      results.push(...page.results);
      cursor = page.next_cursor;
    } while (cursor);
    return results;
  }

  /**
   * Reads (GET) are retried on network errors, 429 and 5xx; writes never are. See retry.ts.
   * `quiet`: nobody is waiting (the start-up warm-up), so a final failure is only a warning.
   */
  private request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    quiet = false,
  ): Promise<unknown> {
    return withReadRetries(() => this.attempt(method, path, body, signal), {
      service: "todoist",
      method,
      signal,
      failLevel: quiet ? "warn" : "error",
      log: this.log,
      policy: this.retryPolicy,
      sleep: this.sleep,
    });
  }

  private async attempt(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
  ): Promise<{ ok: true; value: unknown } | { ok: false; failure: AttemptFailure }> {
    let res: Response;
    try {
      res = await this.fetch(`${API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: withTimeout(signal, REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      return {
        ok: false,
        failure: {
          error: new TodoistError(`Todoist ${method} failed: ${errorKind(err)}`),
          retryable: true,
          fields: { error: errorKind(err) },
        },
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        failure: {
          error: new TodoistError(`Todoist ${method} returned ${res.status}`, res.status),
          retryable: isRetryableStatus(res.status),
          // 429: Todoist turned it away before doing anything, so even a write may retry.
          refusedBeforeWriting: res.status === 429,
          retryAfterMs: retryAfterMs(res.headers.get("Retry-After")),
          fields: { status: res.status },
        },
      };
    }
    // The timeout signal covers the body too, so a slow or cut-off body is a failed attempt like any other.
    try {
      const text = await res.text();
      return { ok: true, value: text ? (JSON.parse(text) as unknown) : null };
    } catch (err) {
      return {
        ok: false,
        failure: {
          error: new TodoistError(`Todoist ${method} failed: ${errorKind(err)}`),
          retryable: true,
          fields: { error: errorKind(err) },
        },
      };
    }
  }
}

/** A description line the service reads back (About, For, For event, the marker), not the task's own text. */
function isServiceLine(line: string): boolean {
  return line.startsWith(ABOUT) || line.startsWith(FOR) || line.startsWith(FOR_EVENT) || line === CREATED_BY_MARKER;
}

function buildDescription(task: ProposedTask, forEventId?: string, marked = true): string {
  const lines: string[] = [];
  if (task.notes.trim()) lines.push(task.notes.trim());
  if (task.about) lines.push(`${ABOUT}${task.about}`);
  if (task.assignee) lines.push(`${FOR}${task.assignee}`);
  if (forEventId) lines.push(`${FOR_EVENT}${forEventId}`);
  if (marked) lines.push(CREATED_BY_MARKER);
  return lines.join("\n");
}
