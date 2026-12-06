import { describe, expect, it } from "vitest";
import { BoardStateSchema } from "../src/board/state.js";
import type { Heartbeat } from "../src/email/heartbeat.js";
import type { AdminProject, AdminTask, TodoistAdmin } from "../src/integrations/todoistAdmin.js";
import {
  BOARD_CLEAR_KEYS,
  BOARD_KEEP_KEYS,
  lookbackDaysFor,
  parseArgs,
  ResetRefused,
  runReset,
  type JsonStore,
  type ResetCalendar,
  type ResetDeps,
  type ResetOptions,
} from "../src/reset/testData.js";
import { email, FakeGmail, FakeProcessedStore } from "./emailFakes.js";

// Made-up data only. Every title, subject and body carries SECRET so the output check can look for it.
const SECRET = "SECRET";
const TODAY = "2026-11-25";

class FakeCalendar implements ResetCalendar {
  deleted: string[] = [];
  constructor(
    public name: string | null,
    public events: { id: string; recurringEventId?: string; summary?: string }[],
  ) {}
  async calendarName() {
    return this.name;
  }
  async listAll() {
    return this.events;
  }
  async deleteEvent(id: string) {
    this.deleted.push(id);
  }
}

class FakeTodoist implements TodoistAdmin {
  calls: string[] = [];
  deleted: string[] = [];
  constructor(
    public projects: AdminProject[],
    public tasks: Record<string, (AdminTask & { content?: string })[]>,
  ) {}
  async listProjects() {
    this.calls.push("listProjects");
    return this.projects;
  }
  async listTasks(projectId: string) {
    this.calls.push("listTasks");
    return this.tasks[projectId] ?? [];
  }
  async deleteTask(id: string) {
    this.calls.push("deleteTask");
    this.deleted.push(id);
  }
}

class FakeStore<T> implements JsonStore<T> {
  generation = 1;
  saves: T[] = [];
  constructor(public value: T) {}
  async load() {
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: T, generation: string) {
    if (generation !== String(this.generation)) return null;
    this.value = structuredClone(value);
    this.saves.push(this.value);
    this.generation++;
    return String(this.generation);
  }
}

const PROJECTS = [
  { id: "p1", name: "Home" },
  { id: "p2", name: "Kids" },
  { id: "p3", name: "Admin" },
  { id: "p4", name: "Shopping" },
  { id: "p5", name: "Not ours" },
];

const board = () => ({
  sessions: { abc: { name: "Kitchen", createdAt: "x", lastSeenAt: "x", expiresAt: "x" } },
  lastUsedStep: 123,
  failures: { count: 1, lastAt: null, lockedUntil: null },
  adminGrants: { g: { expiresAt: "x", session: "abc" } },
  claims: { t1: { name: "Sam", at: "x" } },
  notes: { t1: [{ text: `${SECRET} note`, by: "Kitchen", at: "x" }] },
  inboxSeen: { r1: "x", r2: "x" },
  suggestionsDone: { r3: "x" },
  recentChanges: { tok: { title: SECRET } },
  recentlyDeleted: { s1: { title: `${SECRET} milk`, notes: "", at: "x" } },
  futureKey: { keep: true },
});

function setup(over: { calendarName?: string | null; calendarId?: string; projects?: AdminProject[] } = {}) {
  const calendar = new FakeCalendar(over.calendarName === undefined ? "Family" : over.calendarName, [
    { id: "e1", summary: `${SECRET} swimming` },
    { id: "s1", summary: `${SECRET} weekly club` },
    { id: "s1_20261202", recurringEventId: "s1", summary: `${SECRET} moved club` },
    { id: "s1_20261209", recurringEventId: "s1" },
    { id: "orphan", recurringEventId: "gone" },
  ]);
  const todoist = new FakeTodoist(over.projects ?? PROJECTS, {
    p1: [{ id: "t1", parentId: null, content: SECRET }, { id: "t1a", parentId: "t1" }],
    p4: [{ id: "t2", parentId: null, content: `${SECRET} milk` }],
    p5: [{ id: "keep-me", parentId: null }],
  });
  const boardStore = new FakeStore<Record<string, unknown>>(board());
  const activity = new FakeStore<unknown[]>([{ item: { title: SECRET } }, {}, {}]);
  const heartbeat = new FakeStore<Heartbeat>({ lastSuccessAt: "2026-11-25T08:00:00Z", alertedFor: null });
  const gmail = new FakeGmail([
    email({ id: "old", subject: SECRET, text: SECRET, sentAt: new Date("2026-11-09T23:30:00Z") }), // 9 Nov in London
    email({ id: "edge", subject: SECRET, sentAt: new Date("2026-11-10T00:30:00Z") }), // 10 Nov
    email({ id: "new", subject: SECRET, sentAt: new Date("2026-11-24T10:00:00Z") }),
  ]);
  const processed = new FakeProcessedStore({
    processed: { old: "2026-11-10T01:00:00Z", edge: "2026-11-10T01:00:00Z", other: "2026-11-20T00:00:00Z" },
    failures: { new: { count: 1, lastAt: "2026-11-24T11:00:00Z" } },
  });
  const deps: ResetDeps = {
    calendar: { id: over.calendarId ?? "family123@group.calendar.google.com", admin: calendar },
    todoist,
    state: { board: boardStore, activity, heartbeat },
    email: { gmail, processed },
  };
  const lines: string[] = [];
  const asked: string[] = [];
  let answer = "";
  const io = {
    print: (l: string) => lines.push(l),
    ask: async (q: string) => {
      asked.push(q);
      return answer;
    },
  };
  return {
    deps, calendar, todoist, boardStore, activity, heartbeat, gmail, processed, lines, asked, io,
    answer: (a: string) => (answer = a),
  };
}

const opts = (over: Partial<ResetOptions> = {}): ResetOptions => ({
  parts: new Set(["calendar", "todoist", "state", "email"]),
  apply: false,
  since: "2026-11-10",
  today: TODAY,
  timeZone: "Europe/London",
  ...over,
});

const totalIn = (lines: string[]) => Number(/Total: (\d+)/.exec(lines.join("\n"))![1]);

describe("reset-test-data: dry run", () => {
  it("changes nothing, warns about the schedulers, and prints counts", async () => {
    const s = setup();
    expect(await runReset(s.deps, opts(), s.io)).toBe(true);

    expect(s.calendar.deleted).toEqual([]);
    expect(s.todoist.deleted).toEqual([]);
    expect(s.boardStore.saves).toEqual([]);
    expect(s.activity.saves).toEqual([]);
    expect(s.heartbeat.saves).toEqual([]);
    expect(s.processed.saves).toBe(0);
    expect(s.asked).toEqual([]);

    const out = s.lines.join("\n");
    expect(s.lines[0]).toContain("Pause family-board-email and family-board-heartbeat first");
    expect(out).toContain("Calendar: 3 events");
    expect(out).toContain("Todoist: 3 open tasks");
    expect(out).toContain("Email: 2 messages");
    expect(out).toContain("?lookbackDays=16");
  });

  it("never prints a title, subject or text", async () => {
    const s = setup();
    await runReset(s.deps, opts(), s.io);
    s.answer(String(totalIn(s.lines)));
    await runReset(s.deps, opts({ apply: true }), s.io);
    expect(s.lines.length).toBeGreaterThan(10);
    for (const line of [...s.lines, ...s.asked]) expect(line).not.toContain(SECRET);
  });
});

describe("reset-test-data: apply", () => {
  it("does nothing unless the total is typed back", async () => {
    const s = setup();
    s.answer("yes");
    expect(await runReset(s.deps, opts({ apply: true }), s.io)).toBe(false);
    expect(s.asked).toHaveLength(1);
    expect(s.calendar.deleted).toEqual([]);
    expect(s.todoist.deleted).toEqual([]);
    expect(s.boardStore.saves).toEqual([]);
    expect(s.processed.saves).toBe(0);
  });

  it("deletes, clears and resets once the total matches", async () => {
    const s = setup();
    await runReset(s.deps, opts(), s.io);
    s.answer(String(totalIn(s.lines)));
    expect(await runReset(s.deps, opts({ apply: true }), s.io)).toBe(true);

    expect(s.calendar.deleted).toEqual(["e1", "s1", "orphan"]);
    expect(s.todoist.deleted).toEqual(["t1", "t2"]);
    expect(s.activity.value).toEqual([]);
    expect(s.heartbeat.value).toEqual({ lastSuccessAt: null, alertedFor: null });
  });

  it("runs only the parts asked for", async () => {
    const s = setup();
    await runReset(s.deps, opts({ parts: new Set(["todoist"]) }), s.io);
    s.answer(String(totalIn(s.lines)));
    await runReset(s.deps, opts({ apply: true, parts: new Set(["todoist"]) }), s.io);
    expect(s.todoist.deleted).toEqual(["t1", "t2"]);
    expect(s.calendar.deleted).toEqual([]);
    expect(s.boardStore.saves).toEqual([]);
    expect(s.processed.saves).toBe(0);
  });
});

describe("reset-test-data: calendar", () => {
  it.each([
    ["a calendar with another name", { calendarName: "Sam" }],
    ["a calendar with no name", { calendarName: null }],
    ["primary", { calendarId: "primary" }],
  ])("refuses %s, before anything is changed", async (_, over) => {
    const s = setup(over);
    s.answer("999");
    await expect(runReset(s.deps, opts({ apply: true }), s.io)).rejects.toThrow(ResetRefused);
    expect(s.calendar.deleted).toEqual([]);
    expect(s.todoist.deleted).toEqual([]);
    expect(s.asked).toEqual([]);
  });

  it("counts a repeating series once, with its changed instances going with the master", async () => {
    const s = setup();
    await runReset(s.deps, opts({ parts: new Set(["calendar"]) }), s.io);
    expect(totalIn(s.lines)).toBe(3); // e1, the s1 series, and the orphaned instance
  });
});

describe("reset-test-data: todoist", () => {
  it("deletes tasks only: projects and labels are never touched, and other projects keep theirs", async () => {
    const s = setup();
    await runReset(s.deps, opts({ parts: new Set(["todoist"]) }), s.io);
    s.answer("3");
    await runReset(s.deps, opts({ apply: true, parts: new Set(["todoist"]) }), s.io);
    expect(s.todoist.deleted).not.toContain("keep-me");
    // A subtask goes with its parent.
    expect(s.todoist.deleted).not.toContain("t1a");
    expect(new Set(s.todoist.calls)).toEqual(new Set(["listProjects", "listTasks", "deleteTask"]));
  });

  it("refuses when a project isn't found, before anything is changed", async () => {
    const s = setup({ projects: PROJECTS.filter((p) => p.name !== "Admin") });
    s.answer("999");
    await expect(runReset(s.deps, opts({ apply: true }), s.io)).rejects.toThrow("Todoist projects not found: Admin");
    expect(s.todoist.deleted).toEqual([]);
    expect(s.calendar.deleted).toEqual([]);
  });
});

describe("reset-test-data: state", () => {
  it("knows every board state key as either content or sign-in data", () => {
    const known = [...BOARD_KEEP_KEYS, ...BOARD_CLEAR_KEYS].sort();
    expect(known).toEqual(Object.keys(BoardStateSchema.shape).sort());
  });

  it("keeps the paired screens and sign-in data, and keys it doesn't know; clears content", async () => {
    const s = setup();
    await runReset(s.deps, opts({ parts: new Set(["state"]) }), s.io);
    expect(s.lines.join("\n")).toContain("keeping: sessions, lastUsedStep, failures, adminGrants, oauthCodes, oauthGrants, futureKey");
    s.answer(String(totalIn(s.lines)));
    await runReset(s.deps, opts({ apply: true, parts: new Set(["state"]) }), s.io);

    const before = board();
    expect(s.boardStore.value).toEqual({
      sessions: before.sessions,
      lastUsedStep: before.lastUsedStep,
      failures: before.failures,
      adminGrants: before.adminGrants,
      futureKey: before.futureKey,
    });
    // The service reads the cleared keys back as empty.
    const read = BoardStateSchema.parse(s.boardStore.value);
    expect(read.claims).toEqual({});
    expect(read.inboxSeen).toEqual({});
    expect(read.sessions).toEqual(before.sessions);
  });
});

describe("reset-test-data: email", () => {
  it("clears markers only for messages from --since (London dates), and touches no email", async () => {
    const s = setup();
    await runReset(s.deps, opts({ parts: new Set(["email"]) }), s.io);
    s.answer("2");
    await runReset(s.deps, opts({ apply: true, parts: new Set(["email"]) }), s.io);

    expect(s.processed.state.processed).toEqual({ old: "2026-11-10T01:00:00Z", other: "2026-11-20T00:00:00Z" });
    expect(s.processed.state.failures).toEqual({});
    expect(s.gmail.lookbacks).toEqual([16, 16]);
    // FakeGmail is read-only like the real one: three messages still there.
    expect(s.gmail.messages).toHaveLength(3);
  });

  it("asks Gmail for a window that covers --since, within the job's cap", () => {
    expect(lookbackDaysFor("2026-11-25", TODAY)).toBe(1);
    expect(lookbackDaysFor("2026-11-10", TODAY)).toBe(16);
    expect(lookbackDaysFor("2026-10-28", TODAY)).toBe(28);
  });
});

describe("reset-test-data: arguments", () => {
  it("is a dry run of everything from 28 days ago by default", () => {
    const o = parseArgs([], TODAY);
    expect(o).toMatchObject({ apply: false, since: "2026-10-28" });
    expect("parts" in o && [...o.parts]).toEqual(["calendar", "todoist", "state", "email"]);
  });

  it("takes --apply, repeated --only and --since", () => {
    const o = parseArgs(["--apply", "--only", "email", "--only", "state", "--since", "2026-11-01"], TODAY);
    expect(o).toMatchObject({ apply: true, since: "2026-11-01" });
    expect("parts" in o && [...o.parts]).toEqual(["email", "state"]);
  });

  it.each([
    [["--since", "2026-10-27"], "can't be before 2026-10-28"],
    [["--since", "2026-11-26"], "future"],
    [["--since", "2026-02-30"], "YYYY-MM-DD"],
    [["--since", "all"], "YYYY-MM-DD"],
    [["--only", "gmail"], "--only takes"],
    [["--everything"], "Unknown"],
  ])("refuses %j", (argv, message) => {
    const o = parseArgs(argv, TODAY);
    expect("error" in o && o.error).toContain(message);
  });
});

describe("reset-test-data: Google and Todoist clients", () => {
  it("reads the calendar's name and deletes without notifying anyone; already gone is fine", async () => {
    const { GoogleCalendarAdmin } = await import("../src/integrations/calendarAdmin.js");
    const calls: { method: string; url: string }[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      calls.push({ method: init.method!, url });
      if (init.method === "GET") return new Response(JSON.stringify({ summary: "Family", items: [] }));
      return url.includes("gone") ? new Response("", { status: 410 }) : new Response(null, { status: 204 });
    }) as unknown as typeof globalThis.fetch;
    const admin = new GoogleCalendarAdmin({ calendarId: "c", getAccessToken: async () => "t", fetch, retryDelaysMs: [] });
    expect(await admin.calendarName()).toBe("Family");
    await admin.deleteEvent("e1");
    await admin.deleteEvent("gone");
    expect(calls.slice(1).map((c) => [c.method, new URL(c.url).pathname.split("/").pop(), new URL(c.url).searchParams.get("sendUpdates")])).toEqual([
      ["DELETE", "e1", "none"],
      ["DELETE", "gone", "none"],
    ]);
  });

  it("Todoist: only lists and deletes tasks; a task already gone is fine", async () => {
    const { TodoistRestAdmin } = await import("../src/integrations/todoistAdmin.js");
    const calls: string[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname.replace("/api/v1", "");
      calls.push(`${init.method} ${path}`);
      if (init.method === "DELETE") return path.endsWith("/gone") ? new Response("", { status: 404 }) : new Response(null, { status: 204 });
      return new Response(JSON.stringify({ results: [{ id: "x", name: "Home", parent_id: null }], next_cursor: null }));
    }) as unknown as typeof globalThis.fetch;
    const admin = new TodoistRestAdmin({ token: "t", fetch });
    await admin.listProjects();
    expect(await admin.listTasks("p1")).toEqual([{ id: "x", parentId: null }]);
    await admin.deleteTask("t1");
    await admin.deleteTask("gone");
    expect(calls).toEqual(["GET /projects", "GET /tasks", "DELETE /tasks/t1", "DELETE /tasks/gone"]);
  });
});
