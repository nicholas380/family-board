import { describe, expect, it } from "vitest";
import { PROPOSED_NOTE } from "../src/integrations/eventDescription.js";
import { CalendarError, endTimeFor, GoogleCalendarStore } from "../src/integrations/googleCalendar.js";
import { TodoistTaskStore } from "../src/integrations/todoist.js";
import { CREATED_BY_MARKER } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";

interface Call {
  method: string;
  url: string;
  body: any;
  auth: string | null;
}

/** A fetch that records requests and answers from a route table. */
function fakeFetch(routes: (call: Call) => { status?: number; json?: unknown } | undefined) {
  const calls: Call[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(input),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: new Headers(init?.headers).get("Authorization"),
    };
    calls.push(call);
    const answer = routes(call) ?? { status: 404 };
    return new Response(answer.json === undefined ? null : JSON.stringify(answer.json), { status: answer.status ?? 200 });
  }) as typeof fetch;
  return { fn, calls };
}

const page = (results: unknown[]) => ({ results, next_cursor: null });

describe("TodoistTaskStore", () => {
  const todoistRoutes = (call: Call) => {
    if (call.url.includes("/projects")) {
      return {
        json: page([
          { id: "p1", name: "Home" },
          { id: "p2", name: "kids" },
          { id: "p3", name: "Admin" },
          { id: "p4", name: "Shopping" },
          { id: "p5", name: "Inbox" },
        ]),
      };
    }
    if (call.url.includes("/labels")) return { json: page([{ id: "l1", name: "Proposed" }]) };
    if (call.method === "POST" && call.url.endsWith("/tasks")) {
      return {
        json: {
          id: "t1",
          project_id: call.body.project_id,
          content: call.body.content,
          description: call.body.description,
          labels: call.body.labels,
          checked: false,
          due: call.body.due_date ? { date: call.body.due_date } : null,
        },
      };
    }
    return undefined;
  };

  it("looks projects up by name, and marks the task as the service's", async () => {
    const { fn, calls } = fakeFetch(todoistRoutes);
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger() });

    const stored = await store.add(
      { title: "Swimming kit", dueDate: "2026-11-26", project: "Kids", about: "Jo", assignee: null, notes: "For Thursday's lesson" },
      { proposed: false },
    );

    const post = calls.find((c) => c.method === "POST")!;
    expect(post.url).toBe("https://api.todoist.com/api/v1/tasks");
    expect(post.auth).toBe("Bearer tok");
    expect(post.body).toEqual({
      content: "Swimming kit",
      description: `For Thursday's lesson\nAbout: Jo\n${CREATED_BY_MARKER}`,
      project_id: "p2",
      labels: [],
      due_date: "2026-11-26",
    });
    expect(stored).toMatchObject({
      id: "t1",
      project: "Kids",
      about: "Jo",
      notes: "For Thursday's lesson",
      dueDate: "2026-11-26",
      proposed: false,
      createdByService: true,
    });
  });

  it("adds the Proposed label to proposed tasks", async () => {
    const { fn, calls } = fakeFetch(todoistRoutes);
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger() });
    const stored = await store.add(
      { title: "Pack PE bag", dueDate: null, project: "Kids", about: null, assignee: null, notes: "" },
      { proposed: true },
    );
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body.labels).toEqual(["Proposed"]);
    expect(post.body).not.toHaveProperty("due_date");
    expect(stored.proposed).toBe(true);
  });

  it("Keep (confirm) removes the Why check line and nothing else from the description", async () => {
    const description = `Pack the bag\nWhy check: Added by Family Board on its own judgement\nAbout: Jo\n${CREATED_BY_MARKER}`;
    const { fn, calls } = fakeFetch((call) => {
      const routed = todoistRoutes(call);
      if (routed) return routed;
      if (call.url.includes("/tasks/t9")) return { json: { id: "t9", project_id: "p2", content: "Pack", description, labels: ["Proposed"], checked: false, due: null } };
      return undefined;
    });
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger() });
    await store.confirm("t9");
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body).toEqual({ labels: [], description: `Pack the bag\nAbout: Jo\n${CREATED_BY_MARKER}` });
  });

  it("looks the projects up only once", async () => {
    const { fn, calls } = fakeFetch(todoistRoutes);
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger() });
    const t = { title: "x", dueDate: null, project: "Home", about: null, assignee: null, notes: "" };
    await store.add(t, { proposed: false });
    await store.add(t, { proposed: false });
    expect(calls.filter((c) => c.url.includes("/projects"))).toHaveLength(1);
  });

  it("names any missing project, and tries again next time", async () => {
    let projects = [{ id: "p1", name: "Home" }];
    const { fn } = fakeFetch((call) =>
      call.url.includes("/projects") ? { json: page(projects) } : todoistRoutes(call),
    );
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger() });
    await expect(store.init()).rejects.toThrow("Todoist projects not found: Kids, Admin, Shopping");
    projects = [
      { id: "p1", name: "Home" },
      { id: "p2", name: "Kids" },
      { id: "p3", name: "Admin" },
      { id: "p4", name: "Shopping" },
    ];
    await expect(store.init()).resolves.toBeDefined();
  });

  describe("changing tasks", () => {
    const ours = {
      id: "t9", project_id: "p2", content: "£3 for disco", checked: false, due: { date: "2026-12-02" },
      labels: ["School"],
      description: `Night before.\nAbout: Jo\nFor event: ev1\n${CREATED_BY_MARKER}`,
    };
    const persons = { ...ours, id: "t10", description: "My own note" };
    const routes = (call: Call) => {
      if (call.method === "GET" && call.url.endsWith("/tasks/t9")) return { json: ours };
      if (call.method === "GET" && call.url.endsWith("/tasks/t10")) return { json: persons };
      if (call.method === "GET" && call.url.endsWith("/tasks/gone")) return { status: 404 };
      if (call.method === "POST" && call.url.endsWith("/tasks/t9")) {
        return { json: { ...ours, ...call.body, content: call.body.content ?? ours.content, due: call.body.due_date ? { date: call.body.due_date } : ours.due } };
      }
      if (call.method === "POST" && call.url.endsWith("/comments")) return { json: { id: "c1" } };
      return todoistRoutes(call);
    };

    it("reads back the linked event and the marker", async () => {
      const store = new TodoistTaskStore({ token: "tok", fetch: fakeFetch(routes).fn, log: memoryLogger() });
      expect(await store.get("t9")).toMatchObject({ forEventId: "ev1", createdByService: true, about: "Jo", notes: "Night before." });
      expect(await store.get("gone")).toBeNull();
    });

    it("writes the event link into a new prep task's description", async () => {
      const { fn, calls } = fakeFetch(todoistRoutes);
      const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger() });
      const t = await store.add(
        { title: "Wash PE kit", dueDate: null, project: "Kids", about: null, assignee: null, notes: "" },
        { proposed: true, forEventId: "ev7" },
      );
      expect(calls.find((c) => c.method === "POST")!.body.description).toBe(`For event: ev7\n${CREATED_BY_MARKER}`);
      expect(t.forEventId).toBe("ev7");
    });

    it("changes only the given fields, adds Proposed, and keeps other labels and the link", async () => {
      const { fn, calls } = fakeFetch(routes);
      const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger() });
      await store.update("t9", { dueDate: "2026-12-03", notes: "Night before.\nChanged by email" }, { proposed: true });
      const post = calls.find((c) => c.method === "POST" && c.url.endsWith("/tasks/t9"))!;
      expect(post.body).toEqual({
        labels: ["School", "Proposed"],
        due_date: "2026-12-03",
        description: `Night before.\nChanged by email\nAbout: Jo\nFor event: ev1\n${CREATED_BY_MARKER}`,
      });
    });

    it("refuses to change a task a person made", async () => {
      const { fn, calls } = fakeFetch(routes);
      const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger() });
      await expect(store.update("t10", { title: "x" }, { proposed: true })).rejects.toThrow("person created");
      expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/tasks/t10"))).toBe(false);
    });

    it("adds comments", async () => {
      const { fn, calls } = fakeFetch(routes);
      const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger() });
      await store.addComment("t9", "Completed because the disco was cancelled.");
      expect(calls.at(-1)).toMatchObject({
        method: "POST",
        url: "https://api.todoist.com/api/v1/comments",
        body: { task_id: "t9", content: "Completed because the disco was cancelled." },
      });
    });
  });

  it("never logs the token", async () => {
    const log = memoryLogger();
    const { fn } = fakeFetch(() => ({ status: 500 }));
    const store = new TodoistTaskStore({ token: "super-secret-token", fetch: fn, log });
    await expect(store.init()).rejects.toThrow();
    expect(JSON.stringify(log.lines)).not.toContain("super-secret-token");
  });
});

describe("TodoistTaskStore.listCompleted", () => {
  it("asks for the Shopping project's completed items since then, and sorts newest first", async () => {
    const { fn, calls } = fakeFetch((call) => {
      if (call.url.includes("/projects")) return { json: page([{ id: "p1", name: "Home" }, { id: "p2", name: "Kids" }, { id: "p3", name: "Admin" }, { id: "p4", name: "Shopping" }]) };
      if (call.url.includes("/labels")) return { json: page([]) };
      if (call.url.includes("/tasks/completed/by_completion_date")) {
        return {
          json: {
            items: [
              { id: "a", content: "Eggs", completed_at: "2026-11-22T10:00:00Z" },
              { id: "b", content: "Bread", completed_at: "2026-11-23T08:00:00Z" },
            ],
            next_cursor: null,
          },
        };
      }
      return undefined;
    });
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger() });
    const done = await store.listCompleted("Shopping", new Date("2026-11-16T09:00:00Z"));
    expect(done.map((t) => t.title)).toEqual(["Bread", "Eggs"]);
    const url = calls.find((c) => c.url.includes("by_completion_date"))!.url;
    expect(url).toContain("project_id=p4");
    expect(url).toContain("since=2026-11-16T09%3A00%3A00.000Z");
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });
});

describe("GoogleCalendarStore", () => {
  const created = (call: Call) => ({
    json: { id: "ev1", summary: call.body.summary, description: call.body.description, start: call.body.start, end: call.body.end, extendedProperties: call.body.extendedProperties },
  });

  function store(routes: Parameters<typeof fakeFetch>[0], options: { calendarId?: string } = { calendarId: "family@group.calendar.google.com" }) {
    const { fn, calls } = fakeFetch(routes);
    const log = memoryLogger();
    const s = new GoogleCalendarStore({
      calendarId: options.calendarId,
      getAccessToken: async () => "gtoken",
      timeZone: "Europe/London",
      fetch: fn,
      log,
    });
    return { s, calls, log };
  }

  it("adds an all-day event with the marker", async () => {
    const { s, calls } = store(created);
    const stored = await s.add(
      { title: "PE day", date: "2026-11-27", startTime: null, endTime: null, location: null, about: "Jo", details: "Wear PE kit" },
      { proposed: false },
    );
    const call = calls[0]!;
    expect(call.url).toBe("https://www.googleapis.com/calendar/v3/calendars/family%40group.calendar.google.com/events");
    expect(call.auth).toBe("Bearer gtoken");
    expect(call.body.start).toEqual({ date: "2026-11-27" });
    expect(call.body.end).toEqual({ date: "2026-11-28" });
    expect(call.body.description).toBe(`Wear PE kit\n\nAbout: Jo\n\n${CREATED_BY_MARKER}`);
    expect(call.body.extendedProperties.private).toEqual({ createdBy: "family-board", proposed: "false" });
    expect(stored).toMatchObject({ id: "ev1", date: "2026-11-27", startTime: null, about: "Jo", details: "Wear PE kit", createdByService: true });
  });

  describe("adds an event over several days (#228)", () => {
    const visit = { title: "Visitors", date: "2026-12-27", lastDate: "2026-12-29", startTime: null, endTime: null, location: null, about: null, details: "" };

    it("all day: ends the day after its last day, and reads back its last day", async () => {
      const { s, calls } = store(created);
      const stored = await s.add(visit, { proposed: false });
      expect(calls[0]!.body.start).toEqual({ date: "2026-12-27" });
      expect(calls[0]!.body.end).toEqual({ date: "2026-12-30" });
      expect(stored.lastDate).toBe("2026-12-29");
    });

    it("timed: ends on its last day at its end time, even one earlier in the day than the start", async () => {
      // Google answers with an offset (BST in August), whatever timezone the server runs in.
      const { s, calls } = store((call: Call) => ({
        json: { ...created(call).json, start: { dateTime: "2026-08-01T16:00:00+01:00" }, end: { dateTime: "2026-08-08T10:00:00+01:00" } },
      }));
      const stored = await s.add({ ...visit, title: "Cottage", date: "2026-08-01", lastDate: "2026-08-08", startTime: "16:00", endTime: "10:00" }, { proposed: false });
      expect(calls[0]!.body.start).toEqual({ dateTime: "2026-08-01T16:00:00", timeZone: "Europe/London" });
      expect(calls[0]!.body.end).toEqual({ dateTime: "2026-08-08T10:00:00", timeZone: "Europe/London" });
      expect(stored).toMatchObject({ date: "2026-08-01", lastDate: "2026-08-08", endTime: "10:00" });
    });

    it("one day, as before, when there's no last day", async () => {
      const { s, calls } = store(created);
      await s.add({ ...visit, lastDate: null, startTime: "18:00", endTime: "19:30" }, { proposed: false });
      expect(calls[0]!.body.end).toEqual({ dateTime: "2026-12-27T19:30:00", timeZone: "Europe/London" });
    });
  });

  describe("restore", () => {
    const ours = { id: "ev1", summary: "Fair", description: "", start: { date: "2026-12-05" }, end: { date: "2026-12-06" }, extendedProperties: { private: { createdBy: "family-board", proposed: "true" } } };
    const routes = (event: object, patched: object = { ...event, status: "confirmed" }) => (call: Call) =>
      call.method === "GET" ? { json: event } : call.method === "PATCH" ? { json: patched } : undefined;

    it("reads the deleted event, then patches its status back to confirmed", async () => {
      const { s, calls } = store(routes({ ...ours, status: "cancelled" }));
      expect(await s.restore("ev1")).toMatchObject({ id: "ev1", title: "Fair", createdByService: true });
      expect(calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
      expect(calls[1]!.body).toEqual({ status: "confirmed" });
    });

    it("refuses a person's event before changing anything", async () => {
      const { s, calls } = store(routes({ id: "pe1", status: "cancelled", summary: "Granny", start: { date: "2026-12-05" } }));
      await expect(s.restore("pe1")).rejects.toMatchObject({ kind: "not-ours" });
      expect(calls.map((c) => c.method)).toEqual(["GET"]);
    });

    it("says null when Google kept only the ID, or has nothing", async () => {
      expect(await store(routes({ id: "ev1", status: "cancelled" })).s.restore("ev1")).toBeNull();
      expect(await store(() => ({ status: 410, json: {} })).s.restore("ev1")).toBeNull();
    });

    it("fails if Google answers but the event is still cancelled", async () => {
      const { s } = store(routes({ ...ours, status: "cancelled" }, { ...ours, status: "cancelled" }));
      await expect(s.restore("ev1")).rejects.toMatchObject({ kind: "unavailable" });
    });

    it("leaves an event that's already back as it is", async () => {
      const { s, calls } = store(routes({ ...ours, status: "confirmed" }));
      expect(await s.restore("ev1")).toMatchObject({ id: "ev1" });
      expect(calls.map((c) => c.method)).toEqual(["GET"]);
    });
  });

  it("adds a timed event in London time, an hour long if no end is given", async () => {
    const { s, calls } = store(created);
    await s.add(
      { title: "Disco", date: "2026-12-04", startTime: "18:00", endTime: null, location: "Village Hall", about: null, details: "" },
      { proposed: true },
    );
    expect(calls[0]!.body).toMatchObject({
      location: "Village Hall",
      start: { dateTime: "2026-12-04T18:00:00", timeZone: "Europe/London" },
      end: { dateTime: "2026-12-04T19:00:00", timeZone: "Europe/London" },
    });
    expect(calls[0]!.body.description).toContain("Proposed: suggested by Family Board");
  });

  it("fails clearly, without crashing, when the calendar isn't shared", async () => {
    const { s, log } = store(() => ({ status: 403, json: { error: { message: "Forbidden" } } }));
    const err = await s
      .add({ title: "PE day", date: "2026-11-27", startTime: null, endTime: null, location: null, about: null, details: "" }, { proposed: false })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CalendarError);
    expect((err as CalendarError).kind).toBe("no-access");
    const line = log.lines.find((l) => l.message === "calendar.no_access")!;
    expect(line.severity).toBe("ERROR");
    expect(String(line.fields?.hint)).toContain("Share the Family calendar");
  });

  it("fails clearly when GOOGLE_CALENDAR_ID isn't set", async () => {
    const { s } = store(created, {});
    await expect(
      s.add({ title: "x", date: "2026-11-27", startTime: null, endTime: null, location: null, about: null, details: "" }, { proposed: false }),
    ).rejects.toMatchObject({ kind: "not-configured" });
  });

  it("re-marks an event Proposed when updating it", async () => {
    const existing = {
      id: "ev1", summary: "Disco", description: `£3\n\n${CREATED_BY_MARKER}`, start: { date: "2026-12-03" },
      extendedProperties: { private: { createdBy: "family-board", proposed: "false" } },
    };
    const { s, calls } = store((call) => (call.method === "GET" ? { json: existing } : { json: { ...existing, ...call.body } }));
    const updated = await s.update(
      "ev1",
      { title: "Cancelled: Disco", date: "2026-12-03", startTime: null, endTime: null, location: null, about: null, details: "£3" },
      { proposed: true },
    );
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.body.summary).toBe("Cancelled: Disco");
    expect(patch.body.extendedProperties.private).toEqual({ createdBy: "family-board", proposed: "true" });
    expect(patch.body.description).toContain("Proposed: suggested by Family Board");
    expect(updated.proposed).toBe(true);
  });

  it("links a routine-change event to its main event, reads the link back and keeps it on update (#60)", async () => {
    const { s: add, calls } = store(created);
    const stored = await add.add(
      { title: "Pick up from trip", date: "2026-12-03", startTime: "16:00", endTime: "16:15", location: null, about: null, details: "" },
      { proposed: false, forEventId: "trip1" },
    );
    expect(calls[0]!.body.extendedProperties.private).toEqual({ createdBy: "family-board", proposed: "false", familyBoardParent: "trip1" });
    expect(stored.forEventId).toBe("trip1");

    const existing = {
      id: "ev1", summary: "Pick up from trip", description: CREATED_BY_MARKER, start: { dateTime: "2026-12-03T16:00:00Z" },
      extendedProperties: { private: { createdBy: "family-board", proposed: "false", familyBoardParent: "trip1" } },
    };
    const { s: upd, calls: updCalls } = store((call) => (call.method === "GET" ? { json: existing } : { json: { ...existing, ...call.body } }));
    await upd.update(
      "ev1",
      { title: "Pick up from trip", date: "2026-12-10", startTime: "16:00", endTime: "16:15", location: null, about: null, details: "" },
      { proposed: true },
    );
    expect(updCalls.find((c) => c.method === "PATCH")!.body.extendedProperties.private).toEqual({
      createdBy: "family-board", proposed: "true", familyBoardParent: "trip1",
    });
  });

  it("drops a stale untrusted-sender line only when asked, and keeps the event's state when proposed is left out (#60)", async () => {
    const from = 'From email (Gmail message m1): "Trip" from office@oakfield.example.sch.uk, sent Friday 2026-11-20.';
    const stale = "Sender isn't on the trusted list in the rules Doc: check before acting.";
    const existing = {
      id: "ev1", summary: "Trip", start: { date: "2026-12-03" },
      description: `No times given.\n\n${from}\n${stale}\n\n${CREATED_BY_MARKER}`,
      extendedProperties: { private: { createdBy: "family-board", proposed: "false" } },
    };
    const patchOf = async (options: { dropUntrustedLine?: boolean }) => {
      const { s, calls } = store((call) => (call.method === "GET" ? { json: existing } : { json: { ...existing, ...call.body } }));
      await s.update("ev1", { title: "Trip", date: "2026-12-03", startTime: "09:15", endTime: null, location: null, about: null, details: "No times given." }, options);
      return calls.find((c) => c.method === "PATCH")!.body;
    };
    const dropped = await patchOf({ dropUntrustedLine: true });
    expect(dropped.description).toBe(`No times given.\n\n${from}\n\n${CREATED_BY_MARKER}`);
    expect(dropped.extendedProperties.private.proposed).toBe("false");
    expect((await patchOf({})).description).toContain(stale);
  });

  it("merges an update into the description as it is now, keeping notes and other paragraphs", async () => {
    const note = "Note from the board (Kitchen, 23 Nov): leave by 17:30";
    const typed = "Parking at the church.";
    const from = "From a shared PDF sent by Sam, Monday 2026-11-23.";
    // The note was added after whoever is updating read the event: it's only in the fresh GET.
    const existing = {
      id: "ev1", summary: "Disco", start: { date: "2026-12-03" },
      description: `£3\n\n${from}\n\nAbout: Jo\n\n${CREATED_BY_MARKER}\n\n${note}\n\n${typed}`,
      extendedProperties: { private: { createdBy: "family-board", proposed: "false" } },
    };
    const { s, calls } = store((call) => (call.method === "GET" ? { json: existing } : { json: { ...existing, ...call.body } }));
    await s.update(
      "ev1",
      { title: "Disco", date: "2026-12-04", startTime: null, endTime: null, location: null, about: "Jo", details: `£4\n\nChanged by email 2026-11-23: was date 2026-12-03. Moved.` },
      { proposed: true },
    );
    expect(calls.find((c) => c.method === "PATCH")!.body.description).toBe(
      [
        "£4", from, "Changed by email 2026-11-23: was date 2026-12-03. Moved.", "About: Jo",
        "Proposed: suggested by Family Board, please confirm.", CREATED_BY_MARKER, note, typed,
      ].join("\n\n"),
    );
  });

  it("appends rather than replaces when the description is HTML", async () => {
    const html = `£3<br><br>From email (Gmail message m-1).<br><br>${CREATED_BY_MARKER}<br><br>Note from the board (Kitchen, 23 Nov): leave by 17:30`;
    const existing = {
      id: "ev1", summary: "Disco", start: { date: "2026-12-03" }, description: html,
      extendedProperties: { private: { createdBy: "family-board", proposed: "false" } },
    };
    const { s, calls, log } = store((call) => (call.method === "GET" ? { json: existing } : { json: { ...existing, ...call.body } }));
    const history = 'Changed by email 2026-11-23: was details "£3". Price went up.';
    await s.update(
      "ev1",
      { title: "Disco", date: "2026-12-03", startTime: null, endTime: null, location: null, about: null, details: `£4\n\n${history}` },
      { proposed: true },
    );
    expect(calls.find((c) => c.method === "PATCH")!.body.description).toBe(
      [html, "£4", history, "Proposed: suggested by Family Board, please confirm."].join("\n\n"),
    );
    expect(log.lines.some((l) => l.message === "calendar.html_description")).toBe(true);
  });

  it("gets an event, or null if it's gone", async () => {
    const { s } = store((call) =>
      call.url.endsWith("/events/ev1")
        ? { json: { id: "ev1", summary: "Disco", start: { date: "2026-12-03" } } }
        : call.url.endsWith("/events/old")
          ? { json: { id: "old", status: "cancelled", start: { date: "2026-12-03" } } }
          : { status: 404 },
    );
    expect(await s.get("ev1")).toMatchObject({ title: "Disco", createdByService: false });
    expect(await s.get("old")).toBeNull();
    expect(await s.get("missing")).toBeNull();
  });

  it("refuses to update an event a person created", async () => {
    const { s, calls } = store((call) =>
      call.method === "GET"
        ? { json: { id: "ev9", summary: "Granny's birthday", description: "", start: { date: "2026-12-01" } } }
        : undefined,
    );
    await expect(
      s.update("ev9", { title: "x", date: "2026-12-01", startTime: null, endTime: null, location: null, about: null, details: "" }),
    ).rejects.toMatchObject({ kind: "not-ours" });
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
  });

  it("reads event times back in London time", async () => {
    const { s } = store(() => ({
      json: {
        items: [
          // 17:00 UTC in June is 18:00 BST.
          { id: "a", summary: "Sports day", start: { dateTime: "2026-06-18T17:00:00Z" }, end: { dateTime: "2026-06-18T18:30:00Z" } },
          { id: "b", summary: "Too late", start: { dateTime: "2026-06-19T23:30:00Z" } },
        ],
      },
    }));
    const events = await s.listBetween("2026-06-18", "2026-06-19");
    expect(events.map((e) => [e.title, e.date, e.startTime, e.endTime])).toEqual([["Sports day", "2026-06-18", "18:00", "19:30"]]);
  });

  it("reads the last day of an event over several days, all-day or timed (#172)", async () => {
    const { s } = store(() => ({
      json: {
        items: [
          // Google's all-day end date is the day after the last day.
          { id: "h", summary: "Half term", start: { date: "2026-06-15" }, end: { date: "2026-06-20" } },
          { id: "d", summary: "PE day", start: { date: "2026-06-18" }, end: { date: "2026-06-19" } },
          { id: "t", summary: "Sports day", start: { dateTime: "2026-06-18T17:00:00Z" }, end: { dateTime: "2026-06-19T09:00:00Z" } },
          // Ends at midnight London time (23:00 UTC in June): its last day is the 18th.
          { id: "m", summary: "Disco", start: { dateTime: "2026-06-18T18:00:00Z" }, end: { dateTime: "2026-06-18T23:00:00Z" } },
          { id: "o", summary: "Swim", start: { dateTime: "2026-06-18T08:00:00Z" }, end: { dateTime: "2026-06-18T09:00:00Z" } },
        ],
      },
    }));
    const events = await s.listBetween("2026-06-15", "2026-06-19");
    expect(events.map((e) => [e.title, e.lastDate ?? null])).toEqual([
      ["Half term", "2026-06-19"],
      ["PE day", null],
      ["Sports day", "2026-06-19"],
      ["Disco", null],
      ["Swim", null],
    ]);
    expect(events[1]).not.toHaveProperty("lastDate");
    expect(events[3]).not.toHaveProperty("lastDate");
  });

  it("finds linked events by their property, on any day", async () => {
    const urls: string[] = [];
    const { s } = store((c: { url: string }) => {
      urls.push(c.url);
      return {
        json: {
          items: [
            { id: "p1", summary: "Pick up", start: { dateTime: "2026-12-04T15:00:00Z" }, end: { dateTime: "2026-12-04T15:15:00Z" }, extendedProperties: { private: { familyBoardParent: "trip1" } } },
          ],
        },
      };
    });
    const found = await s.listLinked("trip1");
    expect(found.map((e) => [e.title, e.date, e.forEventId])).toEqual([["Pick up", "2026-12-04", "trip1"]]);
    expect(decodeURIComponent(urls[0]!)).toContain("privateExtendedProperty=familyBoardParent=trip1");
    expect(urls[0]).not.toContain("timeMin");
  });

  it("finds Proposed events after a day, however far ahead, by their property (#206)", async () => {
    const urls: string[] = [];
    const { s } = store((c: { url: string }) => {
      urls.push(c.url);
      return {
        json: {
          items: [
            { id: "a", summary: "Term 1 starts", start: { date: "2027-09-06" }, end: { date: "2027-09-07" }, extendedProperties: { private: { proposed: "true" } } },
            { id: "b", summary: "On the day", start: { date: "2027-05-22" }, end: { date: "2027-05-23" }, extendedProperties: { private: { proposed: "true" } } },
          ],
        },
      };
    });
    const found = await s.listProposedAfter("2027-05-22");
    expect(found.map((e) => [e.title, e.date, e.proposed])).toEqual([["Term 1 starts", "2027-09-06", true]]);
    const url = decodeURIComponent(urls[0]!);
    expect(url).toContain("privateExtendedProperty=proposed=true");
    expect(url).toContain("timeMin=2027-05-22T00:00:00Z");
    expect(url).not.toContain("timeMax");
  });

  it("works out end times", () => {
    expect(endTimeFor("18:00", "19:30")).toBe("19:30");
    expect(endTimeFor("18:00", null)).toBe("19:00");
    expect(endTimeFor("18:00", "17:00")).toBe("19:00");
    expect(endTimeFor("23:30", null)).toBe("23:59");
  });
});

describe("a person's own change on the board (editOnBoard)", () => {
  it("Todoist: changes a person's task, sending no labels and never adding the marker", async () => {
    const persons = {
      id: "t10", project_id: "p1", content: "Book the boiler service", checked: false, due: null,
      labels: ["Proposed", "Mine"], description: "Ring Gas Co\nFor: Sam", updated_at: "2026-11-24T10:00:00Z",
    };
    const { fn, calls } = fakeFetch((call) => {
      if (call.method === "GET" && call.url.endsWith("/tasks/t10")) return { json: persons };
      if (call.method === "POST" && call.url.endsWith("/tasks/t10")) {
        return { json: { ...persons, content: call.body.content, description: call.body.description, due: { date: call.body.due_date }, updated_at: "2026-11-24T10:05:00Z" } };
      }
      if (call.url.includes("/projects")) {
        return { json: page(["Home", "Kids", "Admin", "Shopping"].map((name, i) => ({ id: i ? `p${i + 1}` : "p1", name }))) };
      }
      if (call.url.includes("/labels")) return { json: page([{ id: "l1", name: "Proposed" }]) };
      return undefined;
    });
    const store = new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger() });
    // The ordinary update still refuses it.
    await expect(store.update("t10", { title: "x" }, { proposed: false })).rejects.toThrow(/person/);

    const after = await store.editOnBoard("t10", { title: "Book the boiler service (Tue)", dueDate: "2026-12-01", notes: "Ring Gas Co after 9" });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body).toEqual({ content: "Book the boiler service (Tue)", due_date: "2026-12-01", description: "Ring Gas Co after 9\nFor: Sam" });
    expect(post.body).not.toHaveProperty("labels");
    expect(after).toMatchObject({ createdByService: false, proposed: true, assignee: "Sam", updatedAt: "2026-11-24T10:05:00Z" });
  });

  it("Google: changes a person's event without the marker or touching its private properties", async () => {
    const persons = {
      id: "pe1", summary: "Swimming", description: "Bring goggles", location: "Pool",
      start: { dateTime: "2026-11-27T14:00:00Z" }, end: { dateTime: "2026-11-27T15:00:00Z" },
      extendedProperties: { private: { mine: "yes" } }, updated: "2026-11-24T10:00:00Z",
    };
    const calls: Call[] = [];
    const { fn } = fakeFetch((call) => {
      calls.push(call);
      if (call.method === "GET") return { json: persons };
      if (call.method === "PATCH") return { json: { ...persons, ...call.body, updated: "2026-11-24T10:05:00Z" } };
      return undefined;
    });
    const s = new GoogleCalendarStore({ calendarId: "c", getAccessToken: async () => "g", timeZone: "Europe/London", fetch: fn, log: memoryLogger() });
    await expect(s.update("pe1", { title: "x", date: "2026-11-27", startTime: null, endTime: null, location: null, about: null, details: "" })).rejects.toThrow(/person/);

    const after = await s.editOnBoard("pe1", {
      title: "Swimming", date: "2026-11-27", startTime: "14:30", endTime: "15:30", location: "Leisure centre",
      details: "Bring goggles\n\nChanged on the board (Kitchen) 2026-11-24: was start 14:00.",
    });
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.body).not.toHaveProperty("extendedProperties");
    expect(patch.body.description).not.toContain(CREATED_BY_MARKER);
    expect(patch.body.description).toBe("Bring goggles\n\nChanged on the board (Kitchen) 2026-11-24: was start 14:00.");
    expect(patch.body.start).toEqual({ dateTime: "2026-11-27T14:30:00", timeZone: "Europe/London", date: null });
    expect(patch.body.location).toBe("Leisure centre");
    expect(after).toMatchObject({ createdByService: false, updatedAt: "2026-11-24T10:05:00Z" });
  });

  it("Calendar: restoring a description puts the readable text back and keeps About, Proposed and the marker", async () => {
    const was = "Bring goggles\n\nFrom email 2026-11-20";
    const now = [
      "Bring goggles and a towel",
      "From email 2026-11-20",
      "Changed on the board (Kitchen) 2026-11-25: was start 14:00.",
      "Changed on the board (Kitchen) 2026-11-25: Undone.",
      "About: Jo",
      PROPOSED_NOTE,
      CREATED_BY_MARKER,
    ].join("\n\n");
    const ours = {
      id: "ours1", summary: "Swimming", description: now, location: "Pool",
      start: { dateTime: "2026-11-27T14:00:00Z" }, end: { dateTime: "2026-11-27T15:00:00Z" },
      extendedProperties: { private: { createdBy: "family-board" } }, updated: "2026-11-25T10:00:00Z",
    };
    const calls: Call[] = [];
    const { fn } = fakeFetch((call) => {
      calls.push(call);
      if (call.method === "GET") return { json: ours };
      if (call.method === "PATCH") return { json: { ...ours, ...call.body } };
      return undefined;
    });
    const s = new GoogleCalendarStore({ calendarId: "c", getAccessToken: async () => "g", timeZone: "Europe/London", fetch: fn, log: memoryLogger() });
    const after = await s.editOnBoard(
      "ours1",
      { title: "Swimming", date: "2026-11-27", startTime: "14:00", endTime: "15:00", location: "Pool", details: was },
      { restoreDescription: was },
    );
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.body.description).toBe([was, "About: Jo", PROPOSED_NOTE, CREATED_BY_MARKER].join("\n\n"));
    expect(after.about).toBe("Jo");
    expect(after.details).toBe(was);
  });
});

describe("an event over several days keeps them when it's changed (#226)", () => {
  function store(raw: Record<string, unknown>) {
    const calls: Call[] = [];
    const { fn } = fakeFetch((call) => {
      calls.push(call);
      if (call.method === "GET") return { json: raw };
      if (call.method === "PATCH") return { json: { ...raw, ...call.body } };
      return undefined;
    });
    const s = new GoogleCalendarStore({ calendarId: "c", getAccessToken: async () => "g", timeZone: "Europe/London", fetch: fn, log: memoryLogger() });
    return { s, patch: () => calls.find((c) => c.method === "PATCH")!.body };
  }
  const fields = { location: null, details: "" };
  // Thursday 17:00 to Sunday 10:00 (BST: UTC+1).
  const trip = {
    id: "t1", summary: "Horse holiday", description: "",
    start: { dateTime: "2027-04-22T16:00:00Z" }, end: { dateTime: "2027-04-25T09:00:00Z" }, updated: "2026-11-25T10:00:00Z",
  };

  it("a timed one: a new title keeps its end on the last day, and a new date moves the whole of it", async () => {
    const { s, patch } = store(trip);
    await s.editOnBoard("t1", { ...fields, title: "C horse holiday", date: "2027-04-22", startTime: "17:00", endTime: "10:00" });
    expect(patch().start).toEqual({ dateTime: "2027-04-22T17:00:00", timeZone: "Europe/London", date: null });
    expect(patch().end).toEqual({ dateTime: "2027-04-25T10:00:00", timeZone: "Europe/London", date: null });

    const moved = store(trip);
    await moved.s.editOnBoard("t1", { ...fields, title: "Horse holiday", date: "2027-04-29", startTime: "17:00", endTime: "10:00" });
    expect(moved.patch().end).toMatchObject({ dateTime: "2027-05-02T10:00:00" });
  });

  it("an all-day one keeps its days, and one that ends at midnight still ends at midnight", async () => {
    const half = store({ id: "h", summary: "Half term", description: "", start: { date: "2027-02-15" }, end: { date: "2027-02-20" } });
    await half.s.editOnBoard("h", { ...fields, title: "Half term (Jo)", date: "2027-02-15", startTime: null, endTime: null });
    expect(half.patch().start).toEqual({ date: "2027-02-15", dateTime: null });
    expect(half.patch().end).toEqual({ date: "2027-02-20", dateTime: null });

    // 22:00 to midnight (UTC+0 in November).
    const late = store({ id: "l", summary: "Party", description: "", start: { dateTime: "2026-12-12T22:00:00Z" }, end: { dateTime: "2026-12-13T00:00:00Z" } });
    await late.s.editOnBoard("l", { ...fields, title: "Party!", date: "2026-12-12", startTime: "22:00", endTime: "00:00" });
    expect(late.patch().end).toMatchObject({ dateTime: "2026-12-13T00:00:00" });
  });

  it("Family Board's own update keeps them too", async () => {
    const { s, patch } = store({ ...trip, description: CREATED_BY_MARKER, extendedProperties: { private: { createdBy: "family-board" } } });
    await s.update("t1", { ...fields, title: "Horse holiday", date: "2027-04-22", startTime: "17:00", endTime: "10:00", about: null });
    expect(patch().end).toMatchObject({ dateTime: "2027-04-25T10:00:00" });
  });
});

describe("GoogleCalendarStore.setAbout (#132)", () => {
  const description = ["Pool kit", "From email: school", "About: Jo", "Note from the board (Kitchen, 23 Nov): towel", PROPOSED_NOTE, CREATED_BY_MARKER].join("\n\n");
  const base = {
    id: "ev1", summary: "Swimming", description, location: "Pool",
    start: { dateTime: "2026-11-27T14:00:00Z" }, end: { dateTime: "2026-11-27T15:00:00Z" },
    extendedProperties: { private: { createdBy: "family-board" } }, updated: "2026-11-25T10:00:00Z",
  };
  function store(raw: Record<string, unknown> = base) {
    const calls: Call[] = [];
    const { fn } = fakeFetch((call) => {
      calls.push(call);
      if (call.method === "GET") return { json: raw };
      if (call.method === "PATCH") return { json: { ...raw, ...call.body } };
      return undefined;
    });
    const s = new GoogleCalendarStore({ calendarId: "c", getAccessToken: async () => "g", timeZone: "Europe/London", fetch: fn, log: memoryLogger() });
    return { s, calls };
  }

  it("changes only the About line: one name, several, or cleared", async () => {
    const { s, calls } = store();
    const two = await s.setAbout("ev1", "Jo, Robin");
    expect(two.about).toBe("Jo, Robin");
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(Object.keys(patch.body)).toEqual(["description"]);
    expect(patch.body.description).toBe(description.replace("About: Jo", "About: Jo, Robin"));
    const cleared = await store().s.setAbout("ev1", null);
    expect(cleared.about).toBeNull();
    const c = store();
    await c.s.setAbout("ev1", null);
    expect(c.calls.find((x) => x.method === "PATCH")!.body.description).toBe(description.replace("About: Jo\n\n", ""));
  });

  it("works on a person's event, and adds the line in its place when there wasn't one", async () => {
    const { s, calls } = store({ ...base, description: "Pool kit", extendedProperties: undefined });
    const after = await s.setAbout("ev1", "Sam");
    expect(after).toMatchObject({ about: "Sam", createdByService: false });
    expect(calls.find((c) => c.method === "PATCH")!.body).toEqual({ description: "Pool kit\n\nAbout: Sam" });
  });

  it("never rewrites a person's own paragraph that only starts with 'About: '", async () => {
    const own = "Bring wellies\n\nAbout: parking is round the back, use gate B";
    for (const about of [null, "Jo"]) {
      const { s, calls } = store({ ...base, description: own, extendedProperties: undefined });
      const after = await s.setAbout("ev1", about);
      expect(after.about).toBe(about);
      const sent = calls.find((c) => c.method === "PATCH")!.body.description;
      expect(sent).toBe(about ? `${own}\n\nAbout: Jo` : own);
    }
    // A second line under it is the person's too.
    const twoLines = "About: Jo\nbring kit";
    const { s, calls } = store({ ...base, description: twoLines, extendedProperties: undefined });
    await s.setAbout("ev1", null);
    expect(calls.find((c) => c.method === "PATCH")!.body.description).toBe(twoLines);
  });

  it("changes only the first About line; a second one is kept word for word", async () => {
    const desc = "Pool kit\n\nAbout: Jo\n\nAbout: Robin";
    const { s, calls } = store({ ...base, description: desc, extendedProperties: undefined });
    await s.setAbout("ev1", null);
    expect(calls.find((c) => c.method === "PATCH")!.body.description).toBe("Pool kit\n\nAbout: Robin");
  });
});

describe("a person's own move on the board (moveOnBoard, #168)", () => {
  function todoist(task: Record<string, unknown>) {
    let current = { ...task };
    const { fn, calls } = fakeFetch((call) => {
      if (call.url.includes("/projects")) {
        return { json: page(["Home", "Kids", "Admin", "Shopping"].map((name, i) => ({ id: `p${i + 1}`, name }))) };
      }
      if (call.url.includes("/labels")) return { json: page([{ id: "l1", name: "Proposed" }]) };
      if (call.method === "GET" && call.url.endsWith(`/tasks/${String(task.id)}`)) return { json: current };
      if (call.method === "POST" && call.url.endsWith(`/tasks/${String(task.id)}/move`)) {
        current = { ...current, project_id: call.body.project_id };
        return { json: current };
      }
      return undefined;
    });
    return { store: new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger() }), calls };
  }
  const persons = {
    id: "t20", project_id: "p1", content: "Renew passport", checked: false, due: { date: "2026-12-01" },
    labels: ["Proposed", "Mine"], description: "Photos from Boots\nFor: Sam",
  };

  it("Todoist: moves a person's task with the move call alone, sending only the project", async () => {
    const { store, calls } = todoist(persons);
    const after = await store.moveOnBoard("t20", "Kids");
    const posts = calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => [c.url.replace(/^.*\/api\/v1/, ""), c.body])).toEqual([["/tasks/t20/move", { project_id: "p2" }]]);
    expect(after).toMatchObject({ project: "Kids", title: "Renew passport", dueDate: "2026-12-01", proposed: true, assignee: "Sam", createdByService: false });
  });

  it("Todoist: refuses Shopping and a subtask, and sends nothing when it's already there", async () => {
    const { store, calls } = todoist(persons);
    await expect(store.moveOnBoard("t20", "Shopping" as never)).rejects.toThrow(/Shopping/);
    await store.moveOnBoard("t20", "Home");
    const sub = todoist({ ...persons, parent_id: "t1" });
    await expect(sub.store.moveOnBoard("t20", "Kids")).rejects.toThrow(/subtask/);
    expect([...calls, ...sub.calls].filter((c) => c.method === "POST")).toEqual([]);
  });
});

describe("a person's own conversion on the board (#162)", () => {
  function todoist(task: Record<string, unknown>, extra: { children?: unknown[]; comments?: unknown[] } = {}) {
    const { fn, calls } = fakeFetch((call) => {
      if (call.url.includes("/projects")) {
        return { json: page(["Home", "Kids", "Admin", "Shopping"].map((name, i) => ({ id: `p${i + 1}`, name }))) };
      }
      if (call.url.includes("/labels")) return { json: page([{ id: "l1", name: "Proposed" }]) };
      if (call.method === "GET" && call.url.includes(`/tasks?parent_id=${String(task.id)}`)) return { json: page(extra.children ?? []) };
      if (call.method === "GET" && call.url.includes(`/comments?task_id=${String(task.id)}`)) return { json: page(extra.comments ?? []) };
      if (call.method === "GET" && call.url.endsWith(`/tasks/${String(task.id)}`)) return { json: task };
      if (call.method === "POST" && call.url.endsWith("/tasks")) return { json: { id: "t99", project_id: call.body.project_id, content: call.body.content, description: call.body.description, labels: call.body.labels } };
      return undefined;
    });
    return { store: new TodoistTaskStore({ token: "tok", fetch: fn, log: memoryLogger(), timeZone: "Europe/London" }), calls };
  }
  const persons = { id: "t20", project_id: "p1", content: "Dentist", checked: false, due: { date: "2026-12-01T15:30:00" }, labels: [], description: "Red book" };

  it("Todoist: reads the due time, repeating, subtasks and comments (oldest first, files named), and writes nothing", async () => {
    const { store, calls } = todoist(persons, {
      children: [{ id: "c1", project_id: "p1", content: "x", checked: false }],
      comments: [
        { content: "Second", posted_at: "2026-11-02T00:00:00Z" },
        { content: "", posted_at: "2026-11-03T00:00:00Z", file_attachment: { file_name: "letter.pdf" } },
        { content: "First", posted_at: "2026-11-01T00:00:00Z" },
      ],
    });
    const info = await store.getForConversion("t20");
    expect(info).toMatchObject({ recurring: false, dueTime: "15:30", subtask: false, hasSubtasks: true, comments: ["First", "Second", "(file: letter.pdf)"] });
    expect(info!.task).toMatchObject({ title: "Dentist", dueDate: "2026-12-01", project: "Home", createdByService: false });
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);

    // A due time in UTC is shown in London time; a repeating task and a subtask say so.
    const utc = await todoist({ ...persons, due: { date: "2026-07-01T14:00:00Z", is_recurring: true }, parent_id: "t1" }).store.getForConversion("t20");
    expect(utc).toMatchObject({ dueTime: "15:00", recurring: true, subtask: true, hasSubtasks: false });
    expect(await todoist({ ...persons, checked: true }).store.getForConversion("t20")).toBeNull();
  });

  it("Todoist: a task added byPerson has no marker, so it's a person's", async () => {
    const { store, calls } = todoist(persons);
    const made = await store.add({ title: "Haircut", dueDate: "2026-12-01", project: "Home", about: "Jo", assignee: null, notes: "When: 10:00" }, { proposed: false, byPerson: true });
    expect(calls.find((c) => c.method === "POST")!.body.description).toBe("When: 10:00\nAbout: Jo");
    expect(made.createdByService).toBe(false);
  });

  function google(routes: Parameters<typeof fakeFetch>[0]) {
    const { fn, calls } = fakeFetch(routes);
    return { s: new GoogleCalendarStore({ calendarId: "fam", getAccessToken: async () => "g", timeZone: "Europe/London", fetch: fn, log: memoryLogger() }), calls };
  }
  const theirs = { id: "pe1", summary: "Granny", description: "Bring cake", start: { date: "2026-12-05" }, end: { date: "2026-12-06" } };

  it("Google: an event added byPerson has no marker or createdBy property, so it's a person's", async () => {
    const { s, calls } = google((call) => ({ json: { id: "ev9", summary: call.body.summary, description: call.body.description, start: call.body.start, end: call.body.end, extendedProperties: call.body.extendedProperties } }));
    const made = await s.add({ title: "Dentist", date: "2026-12-01", startTime: null, endTime: null, location: null, about: "Jo", details: "Red book" }, { proposed: false, byPerson: true });
    expect(calls[0]!.body.description).toBe("Red book\n\nAbout: Jo");
    expect(calls[0]!.body.extendedProperties.private).toEqual({ proposed: "false" });
    expect(made.createdByService).toBe(false);
  });

  it("Google: removes and restores a person's event only for a conversion", async () => {
    const del = google((call) => (call.method === "GET" ? { json: theirs } : call.method === "DELETE" ? { status: 204 } : undefined));
    await expect(del.s.remove("pe1")).rejects.toMatchObject({ kind: "not-ours" });
    await del.s.remove("pe1", { personsOwnConversion: true });
    expect(del.calls.map((c) => c.method)).toEqual(["GET", "GET", "DELETE"]);

    const back = google((call) => (call.method === "GET" ? { json: { ...theirs, status: "cancelled" } } : call.method === "PATCH" ? { json: { ...theirs, status: "confirmed" } } : undefined));
    await expect(back.s.restore("pe1")).rejects.toMatchObject({ kind: "not-ours" });
    expect(await back.s.restore("pe1", { personsOwnConversion: true })).toMatchObject({ id: "pe1", createdByService: false });
  });

  it("Google: says when an event is one occurrence of a repeating one", async () => {
    const { s } = google(() => ({ json: { ...theirs, recurringEventId: "base1" } }));
    expect(await s.get("pe1")).toMatchObject({ recurring: true });
    expect(await google(() => ({ json: theirs })).s.get("pe1")).not.toHaveProperty("recurring");
  });
});
