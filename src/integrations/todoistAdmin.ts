import { z } from "zod";
import { withTimeout } from "../abort.js";

/**
 * Todoist access for the one-off `npm run reset-test-data` script, run
 * by hand. Deliberately separate from `TodoistTaskStore`: it can delete
 * any task, so the service's automated jobs must never be given it.
 *
 * It only lists projects and tasks and deletes tasks. It has no way to
 * change or delete projects, labels or filters.
 */

const API = "https://api.todoist.com/api/v1";
const REQUEST_TIMEOUT_MS = 10_000;

const PageSchema = <T extends z.ZodTypeAny>(item: T) =>
  z.object({ results: z.array(item), next_cursor: z.string().nullable() });
const ProjectSchema = z.object({ id: z.string(), name: z.string() });
const TaskSchema = z.object({ id: z.string(), parent_id: z.string().nullable().optional() });

export interface AdminProject {
  id: string;
  name: string;
}
export interface AdminTask {
  id: string;
  parentId: string | null;
}

export interface TodoistAdmin {
  listProjects(): Promise<AdminProject[]>;
  /** Open tasks in one project, subtasks included. */
  listTasks(projectId: string): Promise<AdminTask[]>;
  /** Deletes a task and its subtasks. Already gone counts as done. */
  deleteTask(id: string): Promise<void>;
}

export class TodoistAdminError extends Error {
  override name = "TodoistAdminError";
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export class TodoistRestAdmin implements TodoistAdmin {
  private readonly fetch: typeof fetch;

  constructor(private readonly options: { token: string; fetch?: typeof fetch }) {
    this.fetch = options.fetch ?? fetch;
  }

  listProjects(): Promise<AdminProject[]> {
    return this.getAll("/projects", ProjectSchema);
  }

  async listTasks(projectId: string): Promise<AdminTask[]> {
    const tasks = await this.getAll(`/tasks?project_id=${encodeURIComponent(projectId)}`, TaskSchema);
    return tasks.map((t) => ({ id: t.id, parentId: t.parent_id ?? null }));
  }

  async deleteTask(id: string): Promise<void> {
    try {
      await this.request("DELETE", `/tasks/${encodeURIComponent(id)}`);
    } catch (err) {
      if (err instanceof TodoistAdminError && err.status === 404) return;
      throw err;
    }
  }

  private async getAll<T extends z.ZodTypeAny>(path: string, item: T): Promise<z.infer<T>[]> {
    const results: z.infer<T>[] = [];
    let cursor: string | null = null;
    do {
      const sep = path.includes("?") ? "&" : "?";
      const page = PageSchema(item).parse(
        await this.request("GET", `${path}${sep}limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`),
      );
      results.push(...page.results);
      cursor = page.next_cursor;
    } while (cursor);
    return results;
  }

  private async request(method: "GET" | "DELETE", path: string): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetch(`${API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.options.token}` },
        signal: withTimeout(undefined, REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new TodoistAdminError(`Todoist ${method} failed: network error`);
    }
    if (!res.ok) throw new TodoistAdminError(`Todoist ${method} returned ${res.status}`, res.status);
    try {
      const text = await res.text();
      return text ? (JSON.parse(text) as unknown) : null;
    } catch {
      throw new TodoistAdminError(`Todoist ${method} failed: could not read the response`);
    }
  }
}
