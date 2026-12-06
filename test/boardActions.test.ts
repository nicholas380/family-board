import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BoardActions, NOTE_PREFIX } from "../src/board/actions.js";
import { BoardAuth, csrfTokenFor } from "../src/board/auth.js";
import { BoardDataService } from "../src/board/data.js";
import { BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { memoryLogger } from "../src/log.js";
import { event, FakeCalendarStore, FakeTaskStore, task, withoutTapFeedback } from "./fakes.js";

// Monday 23 November 2026, 09:00 in London.
const MONDAY = new Date("2026-11-23T09:00:00Z");

class FakeStateObject implements VersionedStore<BoardState> {
  value: BoardState = emptyBoardState();
  generation = 1;
  async load() {
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: BoardState, generation: string) {
    if (generation !== String(this.generation)) return null;
    this.value = structuredClone(value);
    this.generation++;
    return String(this.generation);
  }
}

async function setup(options: { people?: string[] } = {}) {
  const clock = { now: MONDAY };
  const now = () => clock.now;
  const key = base32Decode(newSecret())!;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const stateObject = new FakeStateObject();
  const state = new BoardStateService(stateObject, now);
  const data = new BoardDataService({
    tasks,
    calendar,
    timeZone: "Europe/London",
    log,
    now,
    extras: async () => {
      const s = await state.read();
      return { claims: Object.fromEntries(Object.entries(s.claims).map(([id, c]) => [id, c.name])), notes: s.notes };
    },
  });
  const app = createApp({
    board: {
      auth: new BoardAuth({ state, totpKey: key, log, now }),
      data,
      actions: new BoardActions({ tasks, calendar, state, log, now, onChange: () => data.clear(), timeZone: "Europe/London" }),
      log,
      timeZone: "Europe/London",
      now,
      people: options.people ?? ["Sam", "Alex"],
    },
  });
  const code = totp(key, clock.now);
  const login = await app.request("/board/login", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ name: "Kitchen", entered: code.slice(0, 5), key: code[5]! }).toString(),
  });
  const cookie = /fb_session=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")![1]!;
  const csrf = csrfTokenFor(cookie);
  const get = (path: string) => app.request(path, { headers: { Cookie: `fb_session=${cookie}` } });
  const post = (path: string, fields: Record<string, string>) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
      body: new URLSearchParams({ _csrf: csrf, ...fields }).toString(),
    });
  const act = (action: string, fields: Record<string, string>) => post(`/board/actions/${action}`, fields);
  /** Moves the clock on, past the board's 30-second cache. */
  const later = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  /** The no-script actions page behind a row's title on the board (#151), or "" if the title isn't a link. */
  const actionsFor = async (title: string) => {
    const html = await (await get("/board")).text();
    const link = new RegExp(`<a class="title tap" href="([^"]+)">${title}</a>`).exec(html);
    return link ? (await get(link[1]!.replace(/&amp;/g, "&"))).text() : "";
  };
  return { app, tasks, calendar, stateObject, log, csrf, get, post, act, later, actionsFor };
}

describe("notes from the board", () => {
  it("adds a note to any task as a comment, leaving the task itself alone, and shows it on the board", async () => {
    const s = await setup();
    const mine = s.tasks.addByPerson(task({ title: "Book the vet", project: "Home", dueDate: "2026-11-23" }));
    const before = { ...s.tasks.tasks[0]! };
    const res = await s.act("note", { kind: "task", id: mine.id, text: "Ask about Biscuit's teeth", back: "/tasks" });
    expect(res.headers.get("location")).toBe("/board/tasks?msg=done");
    expect(s.tasks.comments).toEqual([{ id: mine.id, text: `${NOTE_PREFIX} (Kitchen, 23 Nov): Ask about Biscuit's teeth` }]);
    expect(s.tasks.tasks[0]).toEqual(before);
    expect(await (await s.get("/board/tasks")).text()).toContain("Note: Ask about Biscuit&#39;s teeth (Kitchen, 23 Nov)");
  });

  it("adds a note to the end of any event's description, changing nothing else, and shows it", async () => {
    const s = await setup();
    const nativity = s.calendar.addByPerson(event({ title: "Nativity (KS1)", date: "2026-11-24", startTime: "14:00", details: "School hall" }));
    await s.act("note", { kind: "event", id: nativity.id, text: "Leave by 13:30 for good seats" });
    const after = s.calendar.events[0]!;
    expect(after).toMatchObject({ title: "Nativity (KS1)", date: "2026-11-24", startTime: "14:00", createdByService: false });
    expect(after.details).toBe(`School hall\n\n${NOTE_PREFIX} (Kitchen, 23 Nov): Leave by 13:30 for good seats`);
    const html = await (await s.get("/board/calendar")).text();
    expect(html).toContain("Nativity (KS1)");
    const home = await (await s.get("/board")).text();
    expect(home).toContain("Nativity (KS1)");
  });

  it("refuses an empty or over-long note", async () => {
    const s = await setup();
    const t = await s.tasks.add(task({ title: "x" }), { proposed: false });
    expect((await s.act("note", { kind: "task", id: t.id, text: "   " })).status).toBe(400);
    expect((await s.act("note", { kind: "task", id: t.id, text: "x".repeat(501) })).status).toBe(400);
    expect(s.tasks.comments).toEqual([]);
  });

  it("has a plain note page with the form", async () => {
    const s = await setup();
    const t = await s.tasks.add(task({ title: "Wash rugby kit" }), { proposed: false });
    const html = await (await s.get(`/board/note?kind=task&id=${t.id}&back=/tasks`)).text();
    expect(html).toContain("Wash rugby kit");
    expect(html).toContain('action="/board/actions/note"');
    expect(html).toContain(`name="_csrf" value="${s.csrf}"`);
    expect(html).toContain('name="back" value="/tasks"');
    expect(withoutTapFeedback(html)).not.toContain("<script");
    expect((await s.get("/board/note?kind=task&id=nope")).status).toBe(303);
  });

  it("never logs what a note says", async () => {
    const s = await setup();
    const t = await s.tasks.add(task({ title: "x" }), { proposed: false });
    await s.act("note", { kind: "task", id: t.id, text: "secret-ish 4471" });
    expect(JSON.stringify(s.log.lines)).not.toContain("4471");
  });
});

describe("I'll do it", () => {
  it("records who on a Family Board task", async () => {
    const s = await setup();
    const t = await s.tasks.add(task({ title: "Sign the form", dueDate: "2026-11-24" }), { proposed: false });
    expect((await s.act("claim", { kind: "task", id: t.id, name: "Alex" })).headers.get("location")).toBe("/board?msg=done");
    expect(s.tasks.tasks[0]!.assignee).toBe("Alex");
  });

  it("adds a comment to a task a person made, and the board shows who", async () => {
    const s = await setup();
    const mine = s.tasks.addByPerson(task({ title: "Call the plumber", project: "Home", dueDate: "2026-11-23" }));
    await s.act("claim", { kind: "task", id: mine.id, name: "Sam" });
    expect(s.tasks.tasks[0]!.assignee).toBeNull();
    expect(s.tasks.comments).toEqual([{ id: mine.id, text: "Sam is doing this (said on the board)" }]);
    const html = await (await s.get("/board")).text();
    expect(html).not.toContain("Nobody&#39;s on this yet: Call the plumber");
    expect(html).toMatch(/Call the plumber[\s\S]*?Sam/);
  });

  it("only offers and accepts the board's people, and does nothing when it's already them", async () => {
    const s = await setup();
    const t = await s.tasks.add(task({ title: "Hay", project: "Home", dueDate: "2026-11-23" }), { proposed: false });
    expect((await s.act("claim", { kind: "task", id: t.id, name: "Mallory" })).status).toBe(400);
    const page = await (await s.get(`/board/claim?kind=task&id=${t.id}`)).text();
    expect(page).toContain('name="name" value="Sam"');
    expect(page).toContain('name="name" value="Alex"');
    await s.act("claim", { kind: "task", id: t.id, name: "Sam" });
    expect((await s.act("claim", { kind: "task", id: t.id, name: "Sam" })).headers.get("location")).toBe("/board?msg=nothing-to-do");
    expect(s.tasks.tasks[0]!.assignee).toBe("Sam");
  });

  describe("changing who (#110)", () => {
    const strip = "Nobody&#39;s doing";

    it("moves a claim on a Family Board task, then lets go of it, and the unclaimed state and strip come back", async () => {
      const s = await setup();
      const t = await s.tasks.add(task({ title: "Sign the form", dueDate: "2026-11-23" }), { proposed: false });
      await s.act("claim", { kind: "task", id: t.id, name: "Sam" });
      s.later(60_000);
      const tapped = await (await s.get("/board")).text();
      expect(tapped).not.toContain(strip);
      // About nobody in particular, so who's doing it is the label, and "Change who" is behind the title.
      const claimed = await s.actionsFor("Sign the form");
      expect(claimed).toContain("Change who&#39;s doing it");
      expect(claimed).not.toContain("I&#39;ll do it");

      expect((await s.act("claim", { kind: "task", id: t.id, name: "Alex" })).headers.get("location")).toBe("/board?msg=done");
      expect(s.tasks.tasks[0]!.assignee).toBe("Alex");
      expect((await s.act("claim", { kind: "task", id: t.id, release: "1" })).headers.get("location")).toBe("/board?msg=done");
      expect(s.tasks.tasks[0]!.assignee).toBeNull();
      s.later(60_000);
      expect(await (await s.get("/board")).text()).toContain(strip);
      const free = await s.actionsFor("Sign the form");
      expect(free).toContain("I&#39;ll do it");
      expect(free).not.toContain("Change who");
      // Nothing left to let go of.
      expect((await s.act("claim", { kind: "task", id: t.id, release: "1" })).headers.get("location")).toBe("/board?msg=nothing-to-do");
    });

    it("moves and releases a claim on a task a person made: board state and one short comment each, no tally", async () => {
      const s = await setup();
      const mine = s.tasks.addByPerson(task({ title: "Call the plumber", project: "Home", dueDate: "2026-11-23" }));
      await s.act("claim", { kind: "task", id: mine.id, name: "Sam" });
      await s.act("claim", { kind: "task", id: mine.id, name: "Alex" });
      expect(s.stateObject.value.claims[mine.id]!.name).toBe("Alex");
      await s.act("claim", { kind: "task", id: mine.id, release: "1" });
      expect(s.stateObject.value.claims[mine.id]).toBeUndefined();
      expect(s.tasks.tasks[0]!.assignee).toBeNull();
      expect(s.tasks.comments.map((c) => c.text)).toEqual([
        "Sam is doing this (said on the board)",
        "Alex is doing this now, not Sam (said on the board)",
        "Alex isn't doing this now (said on the board)",
      ]);
      s.later(60_000);
      const html = await (await s.get("/board")).text();
      expect(await s.actionsFor("Call the plumber")).toContain("I&#39;ll do it");
      expect(html).toContain(strip);
      expect(html).not.toMatch(/\b\d+ (tasks?|things?) (for|each)/i);
    });

    it("leaves a person's task with someone the board didn't record alone", async () => {
      const s = await setup();
      const mine = s.tasks.addByPerson(task({ title: "Hay", project: "Home", dueDate: "2026-11-23", assignee: "Jo" }));
      expect((await s.act("claim", { kind: "task", id: mine.id, name: "Sam" })).headers.get("location")).toBe("/board?msg=nothing-to-do");
      expect(s.tasks.comments).toEqual([]);
    });

    it("offers Nobody and marks who it is now on the claim page, only when someone is doing it", async () => {
      const s = await setup();
      const t = await s.tasks.add(task({ title: "Hay", project: "Home", dueDate: "2026-11-23" }), { proposed: false });
      expect(await (await s.get(`/board/claim?kind=task&id=${t.id}`)).text()).not.toContain('name="release"');
      await s.act("claim", { kind: "task", id: t.id, name: "Sam" });
      const page = await (await s.get(`/board/claim?kind=task&id=${t.id}`)).text();
      expect(page).toContain('name="release" value="1"');
      expect(page).toContain("Sam (now)");
    });

    it("keeps titles out of the logs", async () => {
      const s = await setup();
      const t = await s.tasks.add(task({ title: "Secret-ish 4471", dueDate: "2026-11-23" }), { proposed: false });
      await s.act("claim", { kind: "task", id: t.id, name: "Sam" });
      await s.act("claim", { kind: "task", id: t.id, name: "Alex" });
      await s.act("claim", { kind: "task", id: t.id, release: "1" });
      expect(JSON.stringify(s.log.lines)).not.toContain("4471");
    });
  });

  it("offers \"I'll do it\" behind an unclaimed task's title, and not without people", async () => {
    const s = await setup();
    const t = await s.tasks.add(task({ title: "Sign the form", dueDate: "2026-11-23" }), { proposed: false });
    const page = await s.actionsFor("Sign the form");
    expect(page).toContain(`href="/board/claim?kind=task&amp;id=${t.id}&amp;back="`);
    expect(page).toContain("I&#39;ll do it");
    const none = await setup({ people: [] });
    await none.tasks.add(task({ title: "Sign the form", dueDate: "2026-11-23" }), { proposed: false });
    const nobody = await none.actionsFor("Sign the form");
    expect(nobody).toContain("Note");
    expect(nobody).not.toContain("I&#39;ll do it");
    // Asking for it in the address doesn't add it: the page checks each action again.
    const asked = await (await none.get(`/board/item?kind=task&id=${none.tasks.tasks[0]!.id}&do=claim,note`)).text();
    expect(asked).not.toContain("I&#39;ll do it");
  });

  it("says who sent it and how, under the title (#184)", async () => {
    const s = await setup();
    await s.tasks.add(task({ title: "Sign the form", dueDate: "2026-11-23", notes: "Sent by Alex from ChatGPT, Monday 2026-11-23." }), { proposed: false });
    expect(await s.actionsFor("Sign the form")).toContain('<p class="source">From Alex, via ChatGPT</p>');
  });

  it("shows the whole write-up on the item's page, even with nothing else to do there (#200)", async () => {
    const s = await setup();
    const t = await s.tasks.add(
      task({ title: "Sign the form", dueDate: "2026-11-23", notes: "Consent for the trip.\nReturn by Friday with £5." }),
      { proposed: false },
    );
    const page = await s.actionsFor("Sign the form");
    expect(page).toContain("Consent for the trip.\nReturn by Friday with £5.");
    const only = await s.get(`/board/item?kind=task&id=${t.id}&do=`);
    expect(only.status).toBe(200);
    expect(await only.text()).toContain("Return by Friday with £5.");
  });

  it("sends an unknown item, or one with nothing to do, back to the board (#151)", async () => {
    const s = await setup();
    const t = await s.tasks.add(task({ title: "Sign the form", dueDate: "2026-11-23" }), { proposed: false });
    expect((await s.get("/board/item?kind=task&id=nope&do=note")).headers.get("location")).toBe("/board?msg=not-found");
    expect((await s.get(`/board/item?kind=task&id=${t.id}&do=about`)).headers.get("location")).toBe("/board");
  });
});

describe("shopping from the board", () => {
  it("adds an item, not Proposed", async () => {
    const s = await setup();
    const res = await s.post("/board/shopping/add", { title: "  Oat   milk " });
    expect(res.headers.get("location")).toBe("/board/shopping?msg=added");
    expect(s.tasks.tasks).toEqual([expect.objectContaining({ title: "Oat milk", project: "Shopping", proposed: false })]);
    expect((await s.post("/board/shopping/add", { title: "   " })).headers.get("location")).toBe("/board/shopping?msg=invalid");
    expect(s.tasks.tasks).toHaveLength(1);
  });

  it("Recently bought lists items ticked off in the last 7 days, newest first, with Add again", async () => {
    const s = await setup();
    const now = MONDAY.getTime();
    const iso = (ms: number) => new Date(now - ms).toISOString();
    const make = async (title: string, ago: number) => {
      const t = await s.tasks.add(task({ title, project: "Shopping" }), { proposed: false });
      await s.tasks.complete(t.id);
      s.tasks.completedAt[t.id] = iso(ago);
    };
    await make("Eggs", 3 * 86_400_000);
    await make("Bread", 60_000);
    await make("Old jam", 9 * 86_400_000);
    await s.tasks.add(task({ title: "Bread", project: "Shopping" }), { proposed: false });

    const list = await (await s.get("/board/shopping")).text();
    expect(list).not.toContain("Add again");
    expect(list).toContain('<a class="btn" href="/board/shopping?bought=1">Recently bought</a>');
    const html = await (await s.get("/board/shopping?bought=1")).text();
    expect(html).toContain("Recently bought");
    // Opened, it sits in its own box with Hide at the top, above the items.
    expect(html).toContain('class="bought open"');
    expect(html.indexOf('href="/board/shopping">Hide</a>')).toBeLessThan(html.indexOf('aria-labelledby="h-bought"'));
    expect(html.indexOf("Bread")).toBeLessThan(html.indexOf("Eggs"));
    expect(html).not.toContain("Old jam");
    // Bread is already back on the list; Eggs can be added again.
    expect(html.match(/Add again/g)).toHaveLength(1);
    expect(html).toContain("on the list");
    // The title and its date are separate lines, not run together (#139).
    expect(html).toMatch(/<span class="title">Bread<\/span><span class="meta">[^<]*· on the list<\/span>/);

    const res = await s.post("/board/shopping/add", { title: "Eggs", bought: "1" });
    expect(res.headers.get("location")).toBe("/board/shopping?msg=added&bought=1");
    expect(s.tasks.tasks.filter((t) => t.title === "Eggs" && !t.completed)).toHaveLength(1);
  });

  it("Tasks can be narrowed to one person: tasks about them, or claimed by them", async () => {
    const s = await setup();
    await s.tasks.add(task({ title: "Book dentist", project: "Admin", about: "Sam" }), { proposed: false });
    await s.tasks.add(task({ title: "Swimming kit", project: "Kids", about: "Jo, Sam" }), { proposed: false });
    await s.tasks.add(task({ title: "Fix gutter", project: "Home", assignee: "Sam" }), { proposed: false });
    await s.tasks.add(task({ title: "Nursery fees", project: "Admin", about: "Robin" }), { proposed: false });
    await s.tasks.add(task({ title: "Bins", project: "Home" }), { proposed: false });

    const all = await (await s.get("/board/tasks")).text();
    for (const t of ["Book dentist", "Swimming kit", "Fix gutter", "Nursery fees", "Bins"]) expect(all).toContain(t);
    expect(all).toContain('href="/board/tasks?who=Sam"');

    const html = await (await s.get("/board/tasks?who=sam")).text();
    for (const t of ["Book dentist", "Swimming kit", "Fix gutter"]) expect(html).toContain(t);
    for (const t of ["Nursery fees", "Bins"]) expect(html).not.toContain(t);
    // Like the "who's doing it" buttons: a person button with their coloured dot.
    expect(html).toMatch(/class="btn person" href="\/board\/tasks\?who=Sam" aria-pressed="true"><span class="dot"/);
    // Alex has nothing, and the page says so rather than going blank.
    expect(await (await s.get("/board/tasks?who=Alex")).text()).toContain("Nothing open for Alex.");

    // A name that isn't one of the household's shows everyone.
    expect(await (await s.get("/board/tasks?who=Nobody")).text()).toContain("Bins");
  });

  it("Recently bought says so when Todoist can't answer", async () => {
    const s = await setup();
    s.tasks.failWith = new Error("down");
    expect(await (await s.get("/board/shopping?bought=1")).text()).toContain("Couldn&#39;t get the list from Todoist");
  });

  it("deletes a shopping item, and puts it back on Undo within 10 minutes", async () => {
    const s = await setup();
    const milk = await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    const res = await s.act("delete", { kind: "task", id: milk.id, back: "/shopping" });
    expect(res.headers.get("location")).toBe(`/board/shopping?msg=deleted&restore=${milk.id}`);
    expect(s.tasks.deleted).toEqual([milk.id]);
    expect(await (await s.get(res.headers.get("location")!)).text()).toContain("Undo");

    s.later(9 * 60_000);
    await s.act("restore", { kind: "task", id: milk.id, back: "/shopping" });
    expect(s.tasks.tasks.map((t) => [t.title, t.project])).toEqual([["Milk", "Shopping"]]);
  });

  it("refuses Undo after 10 minutes", async () => {
    const s = await setup();
    const milk = await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    await s.act("delete", { kind: "task", id: milk.id });
    s.later(11 * 60_000);
    expect((await s.act("restore", { kind: "task", id: milk.id })).headers.get("location")).toBe("/board?msg=too-late");
    expect(s.tasks.tasks).toEqual([]);
  });

  it("won't delete anything outside Shopping", async () => {
    const s = await setup();
    const mine = s.tasks.addByPerson(task({ title: "Tax return", project: "Admin" }));
    const ours = await s.tasks.add(task({ title: "Wash kit", project: "Kids" }), { proposed: false });
    expect((await s.act("delete", { kind: "task", id: mine.id })).headers.get("location")).toBe("/board?msg=not-allowed");
    expect((await s.act("delete", { kind: "task", id: ours.id })).headers.get("location")).toBe("/board?msg=not-allowed");
    expect(s.tasks.deleted).toEqual([]);
  });

  it("puts the add box and a × on each row, with the CSRF token in every form", async () => {
    const s = await setup();
    await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    const html = await (await s.get("/board/shopping")).text();
    expect(html).toContain('action="/board/shopping/add"');
    expect(html).toContain('aria-label="Delete: Milk"');
    expect(html).toContain('aria-label="Done: Milk"');
    const forms = html.match(/<form method="post"/g) ?? [];
    const tokens = html.match(new RegExp(`name="_csrf" value="${s.csrf}"`, "g")) ?? [];
    expect(tokens.length).toBe(forms.length);
  });
});

describe("the automated jobs' limits are unchanged", () => {
  it("still can't change or delete what a person made through the stores' own update and remove", async () => {
    const s = await setup();
    const mine = s.tasks.addByPerson(task({ title: "Mine" }));
    await expect(s.tasks.update(mine.id, { title: "Changed" }, { proposed: false })).rejects.toThrow("person created");
    const theirs = s.calendar.addByPerson(event({ title: "Theirs" }));
    await expect(s.calendar.remove(theirs.id)).rejects.toThrow("person created");
  });
});
