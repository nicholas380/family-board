import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { buildIslands } from "../scripts/build-islands.js";
import type { ActivityEntry, ActivityRecord } from "../src/activity/log.js";
import { createApp } from "../src/app.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth, csrfTokenFor } from "../src/board/auth.js";
import { buildBoardData, BoardDataService, reasonIn } from "../src/board/data.js";
import { arrived, buildInbox, changeLine, dayDates, inboxRowView, INBOX_DAYS, question, whereLine, type InboxEntry } from "../src/board/inbox.js";
import type { IslandsAsset } from "../src/board/islandsAsset.js";
import { DEFAULT_SETTINGS } from "../src/board/settings.js";
import { INBOX_LABELS, INBOX_PREVIEW } from "../src/board/shared.js";
import { boardExtras, BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { INBOX_LABEL_COLOURS } from "../src/board/view.js";
import { InboxRow } from "../src/board/inboxView.js";
import { UNTRUSTED_SENDER_LINE } from "../src/integrations/eventDescription.js";
import type { StoredEvent, StoredTask } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { event, FakeCalendarStore, FakeTaskStore, task } from "./fakes.js";

const TZ = "Europe/London";
// Tuesday 24 November 2026, 19:30 in London.
const NOW = new Date("2026-11-24T19:30:00Z");
const DAY = 86_400_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

let n = 0;
function t(o: Partial<StoredTask> = {}): StoredTask {
  n++;
  return {
    id: `t${n}`, title: `Task ${n}`, dueDate: null, project: "Kids", about: null, assignee: null, notes: "",
    completed: false, proposed: false, createdByService: true, forEventId: null, createdAt: null, ...o,
  };
}
function e(o: Partial<StoredEvent> = {}): StoredEvent {
  n++;
  return {
    id: `e${n}`, title: `Event ${n}`, date: "2026-11-28", startTime: null, endTime: null, location: null, about: null,
    details: "", proposed: false, createdByService: true, createdAt: null, ...o,
  };
}
function rec(o: Partial<ActivityRecord> & { item: ActivityRecord["item"] }): ActivityRecord {
  n++;
  return {
    id: `a${n}`, at: ago(60_000), action: "added", where: {}, source: { type: "email", label: "Email: Class letter" }, ...o,
  };
}
const itemOf = (x: StoredTask | StoredEvent, kind: "task" | "event" = "dueDate" in x ? "task" : "event") => ({ kind, id: x.id, title: x.title });

function inbox(tasks: StoredTask[], events: StoredEvent[], records: ActivityRecord[] | null, seen: Record<string, string> = {}) {
  const data = buildBoardData(tasks, events, NOW, TZ, [], { claims: {}, notes: {}, inboxSeen: seen });
  return buildInbox(data, records, NOW);
}
const view = (entry: InboxEntry) => inboxRowView(entry, { settings: DEFAULT_SETTINGS, nightColours: false, now: NOW, timeZone: TZ });

// ---------------------------------------------------------------- building the list

describe("building the Inbox", () => {
  it("makes a Proposed task a 'Check new task' row asking a plain question, with the guess as the reason", () => {
    const costume = t({ title: "Send in costume", project: "Kids", dueDate: "2026-12-01", about: "Jo", proposed: true, notes: "Assumed: the costume, the letter lists one per class\nFrom email …" });
    const { entries } = inbox([costume], [], []);
    expect(entries.map((x) => x.type)).toEqual(["check-task"]);
    const row = view(entries[0]!);
    expect(INBOX_LABELS[row.type]).toBe("Check new task");
    expect(row.question).toBe("Added to Kids, due Tue 1 Dec. It guessed the costume, the letter lists one per class. Keep it?");
    expect(row).toMatchObject({ who: "Jo", where: "Kids · due Tue 1 Dec", keep: true, remove: true, done: false, seen: false });
  });

  it("takes the reason from the rule that made it Proposed, or asks plainly with none", () => {
    const untrusted = t({ title: "Pay for the trip", dueDate: "2026-12-01", proposed: true, notes: `From email …\n${UNTRUSTED_SENDER_LINE}` });
    const plain = t({ title: "Bring a bag", dueDate: "2026-12-01", proposed: true });
    const fair = e({ title: "Christmas fair", date: "2026-12-05", startTime: "10:00", proposed: true });
    const rows = inbox([untrusted, plain], [fair], []).entries.map(view);
    const q = (title: string) => rows.find((r) => r.title === title)!.question;
    expect(q("Pay for the trip")).toBe("Added to Kids, due Tue 1 Dec. The sender isn't on the trusted list. Keep it?");
    expect(q("Bring a bag")).toBe("Added to Kids, due Tue 1 Dec. Keep it?");
    expect(q("Christmas fair")).toBe("Added to the calendar for Sat 5 Dec, 10:00. Keep it?");
    expect(rows.find((r) => r.title === "Christmas fair")).toMatchObject({ type: "check-event", where: "Calendar · Sat 5 Dec, 10:00" });
  });

  it("reads reasons from what the notes already say", () => {
    expect(reasonIn("Assumed: 6 read as 6pm.\nFrom email")).toBe("It guessed 6 read as 6pm.");
    expect(reasonIn("Family Board didn't change anything: the item was added by a person, so Family Board leaves it alone.")).toBe(
      "It didn't change anything: the item was added by a person, so Family Board leaves it alone.",
    );
    expect(reasonIn("Just details")).toBeNull();
  });

  it("makes a task from an email the job gave up on 'Couldn't read', with Done", () => {
    const byNote = t({ title: "Sort out: email from a@b.c about Trip", project: "Admin", proposed: true, notes: "Family Board couldn't read this email after 3 tries, so it needs a person.\nFrom email …" });
    const byRecord = t({ title: "Sort out: an email that couldn't be read", project: "Admin", proposed: true });
    const { entries } = inbox([byNote, byRecord], [], [rec({ action: "gave_up", item: itemOf(byRecord) })]);
    expect(entries.map((x) => x.type)).toEqual(["couldnt-read", "couldnt-read"]);
    expect(view(entries[0]!)).toMatchObject({ done: true, keep: false, remove: false });
  });

  it("makes `added` records New and `changed` records Changed, combining the from → to", () => {
    const swim = t({ title: "Swimming kit", dueDate: "2026-11-26", about: "Jo" });
    const play = e({ title: "Nativity", date: "2026-12-09", startTime: "17:30", about: "Jo" });
    const records = [
      rec({ action: "added", item: itemOf(swim), at: ago(3 * 60_000), source: { type: "voice", label: "Said by Sam (Alexa)" } }),
      rec({ action: "changed", item: itemOf(play), at: ago(2 * DAY), change: { startTime: { from: "18:00", to: "17:45" } } }),
      rec({ action: "changed", item: itemOf(play), at: ago(DAY), change: { startTime: { from: "17:45", to: "17:30" }, location: { from: null, to: "Church" } } }),
    ];
    const { entries, newOrChanged } = inbox([swim], [play], records);
    expect(newOrChanged).toBe(2);
    const [fresh, changed] = entries.map(view);
    expect(fresh).toMatchObject({ type: "new", title: "Swimming kit", source: "Said by Sam (Alexa) · today 19:27", seen: true });
    expect(changed).toMatchObject({ type: "changed", change: "Time 18:00 → 17:30 · Place: Church", where: "Calendar · Wed 9 Dec, 17:30" });
    expect(changed!.records).toHaveLength(2);
  });

  it("shows a long new details text shortened, and says when something was cancelled", () => {
    const long = "Bring a packed lunch and a waterproof coat. ".repeat(6);
    expect(changeLine({ change: { details: { from: "Old", to: long } }, cancelled: false })).toMatch(/^Details: Bring a packed lunch.{20,70}…$/);
    expect(changeLine({ change: { title: { from: "Disco", to: "Cancelled: Disco" } }, cancelled: true })).toBe("Cancelled");
    expect(changeLine({ change: { date: { from: "2026-12-05", to: "2026-12-12" } }, cancelled: false })).toBe("Date Sat 5 Dec → Sat 12 Dec");
  });

  it("leaves out Shopping, and items that no longer exist", () => {
    const milk = t({ title: "Milk", project: "Shopping" });
    const done = t({ title: "Done already", completed: true });
    const records = [
      rec({ action: "added", item: itemOf(milk), where: { project: "Shopping" } }),
      rec({ action: "added", item: itemOf(done) }),
      rec({ action: "added", item: { kind: "event", id: "deleted-event", title: "Gone" } }),
    ];
    expect(inbox([milk, done], [], records).entries).toEqual([]);
  });

  it("counts an event further ahead than the calendar grid as still there", () => {
    const panto = e({ title: "Panto", date: "2027-01-09" });
    expect(inbox([], [panto], [rec({ action: "added", item: itemOf(panto) })]).entries.map((x) => x.type)).toEqual(["new"]);
  });

  it("shows a proposed item only as 'Check new …' until it's confirmed, then as New unless the board confirmed it", () => {
    const waiting = t({ title: "Waiting", proposed: true });
    const confirmedInTodoist = t({ title: "Confirmed in Todoist" });
    const confirmedHere = t({ title: "Kept on the board" });
    const records = [
      rec({ action: "proposed", item: itemOf(waiting), at: ago(3 * 60_000) }),
      rec({ action: "proposed", item: itemOf(confirmedInTodoist), at: ago(3 * 60_000) }),
      rec({ action: "proposed", item: itemOf(confirmedHere), at: ago(3 * 60_000) }),
      rec({ action: "confirmed", item: itemOf(confirmedHere), at: ago(60_000), source: { type: "board", label: "Kitchen" } }),
    ];
    const { entries } = inbox([waiting, confirmedInTodoist, confirmedHere], [], records);
    expect(entries.map((x) => [x.type, x.item.title])).toEqual([
      ["check-task", "Waiting"],
      ["new", "Confirmed in Todoist"],
    ]);
    // The source line comes from the record.
    expect(view(entries[0]!).source).toBe("Email: Class letter · today 19:27");
  });

  it("puts what needs you first, then New and Changed, each newest first", () => {
    const old = t({ title: "Old check", proposed: true, createdAt: ago(3 * DAY) });
    const recent = t({ title: "Recent check", proposed: true, createdAt: ago(DAY) });
    const a = t({ title: "New A" });
    const b = e({ title: "Changed B" });
    const records = [
      rec({ action: "added", item: itemOf(a), at: ago(5 * 60_000) }),
      rec({ action: "changed", item: itemOf(b), at: ago(60_000), change: { date: { from: "2026-11-27", to: "2026-11-28" } } }),
    ];
    expect(inbox([old, recent, a], [b], records).entries.map((x) => x.item.title)).toEqual(["Recent check", "Old check", "Changed B", "New A"]);
  });

  it("drops New and Changed rows after 7 days, but never what needs you", () => {
    const a = t({ title: "Last week" });
    const b = t({ title: "Still waiting", proposed: true, createdAt: ago(10 * DAY) });
    const records = [rec({ action: "added", item: itemOf(a), at: ago(INBOX_DAYS * DAY + 60_000) })];
    expect(inbox([a, b], [], records).entries.map((x) => x.item.title)).toEqual(["Still waiting"]);
    expect(view(inbox([b], [], []).entries[0]!).source).toBe("Sat 14 Nov");
  });

  it("shows a suggested change to a person's event as needing you, with no Keep, Remove, Done or Seen", () => {
    const party = e({ title: "Party", createdByService: false, startTime: "14:00" });
    const records = [rec({ action: "suggested", item: itemOf(party), change: { startTime: { from: "14:00", to: "15:00" } } })];
    const row = view(inbox([], [party], records).entries[0]!);
    expect(row).toMatchObject({ type: "suggested", change: "Time 14:00 → 15:00", keep: false, remove: false, done: false, seen: false });
    expect(INBOX_LABELS[row.type]).toBe("Change to your event");
  });

  it("asks about a suggestion with its reason, shows before → after, and offers Apply change and Ignore as forms", () => {
    const swim = e({ title: "Junior Otters swimming", createdByService: false, date: "2026-12-05", startTime: "10:00" });
    const records = [
      rec({
        action: "suggested", item: itemOf(swim), source: { type: "share", label: "Shared by Sam (PDF)" },
        change: { startTime: { from: "10:00", to: "10:30" } }, reason: "Pool letter says Saturday lessons now start at 10:30.",
      }),
    ];
    const row = view(inbox([], [swim], records).entries[0]!);
    expect(row.question).toBe("Family Board thinks this has changed. Pool letter says Saturday lessons now start at 10:30. Apply the change?");
    expect(row.change).toBe("Time 10:00 → 10:30");
    const html = String(InboxRow({ row, csrf: "c", back: "" }));
    expect(html).toContain("Change to your event");
    expect(html).toContain("Time 10:00 → 10:30");
    expect(html).not.toContain("disabled");
    // Without JavaScript: plain forms posting the row's records, with the CSRF token.
    expect(html).toContain(`<form method="post" action="/board/actions/suggestion-apply"`);
    expect(html).toContain(`<form method="post" action="/board/actions/suggestion-ignore"`);
    expect(html.match(new RegExp(`name="records" value="${records[0]!.id}"`, "g"))).toHaveLength(2);
    expect(html.match(/name="_csrf" value="c"/g)).toHaveLength(2);
    expect(html).toMatch(/<button type="submit" class="btn primary" aria-label="Apply change: Junior Otters swimming">\s*Apply change/);
    expect(html).toMatch(/<button type="submit" class="btn" aria-label="Ignore: Junior Otters swimming">\s*Ignore/);
  });

  it("leaves out suggestions applied or ignored, and still shows a different one for the same event", () => {
    const party = e({ title: "Party", createdByService: false, startTime: "14:00" });
    const first = rec({ action: "suggested", item: itemOf(party), at: ago(2 * 60_000), change: { startTime: { from: "14:00", to: "15:00" } } });
    const other = rec({ action: "suggested", item: itemOf(party), change: { location: { from: null, to: "Village hall" } } });
    const data = buildBoardData([], [party], NOW, TZ, [], { claims: {}, notes: {}, suggestionsDone: { [first.id]: ago(1000) } });
    expect(buildInbox(data, [first], NOW).entries).toEqual([]);
    const both = buildInbox(data, [first, other], NOW).entries;
    expect(both).toHaveLength(1);
    expect(both[0]).toMatchObject({ type: "suggested", records: [other.id], change: { location: { from: null, to: "Village hall" } } });
  });

  it("still shows what needs you when the activity log can't be read", () => {
    const x = t({ title: "Check me", proposed: true });
    const result = inbox([x], [], null);
    expect(result.entries.map((r) => r.type)).toEqual(["check-task"]);
    expect(result.needYou).toBe(1);
  });

  it("says when something arrived", () => {
    expect(arrived("2026-11-24T19:21:00Z", NOW, TZ)).toBe("today 19:21");
    expect(arrived("2026-11-23T08:00:00Z", NOW, TZ)).toBe("yesterday");
    expect(arrived("2026-11-21T08:00:00Z", NOW, TZ)).toBe("Sat 21 Nov");
  });
});

// ---------------------------------------------------------------- Seen

describe("Seen", () => {
  const swim = t({ title: "Swimming kit" });
  const first = rec({ action: "added", item: itemOf(swim), at: ago(DAY) });

  it("hides one row once its records are seen", () => {
    expect(inbox([swim], [], [first]).entries).toHaveLength(1);
    expect(inbox([swim], [], [first], { [first.id]: NOW.toISOString() }).entries).toHaveLength(0);
  });

  it("shows an item again when it changes after it was seen", () => {
    const later = rec({ action: "changed", item: itemOf(swim), at: ago(60_000), change: { dueDate: { from: "2026-11-26", to: "2026-11-27" } } });
    const { entries } = inbox([swim], [], [first, later], { [first.id]: ago(DAY / 2) });
    expect(entries.map((x) => x.type)).toEqual(["changed"]);
    expect(changeLine(entries[0]!)).toBe("Due Thu 26 Nov → Fri 27 Nov");
  });

  it("never hides a row that needs you", () => {
    const x = t({ title: "Check me", proposed: true });
    const r = rec({ action: "proposed", item: itemOf(x) });
    expect(inbox([x], [], [r], { [r.id]: NOW.toISOString() }).entries.map((y) => y.type)).toEqual(["check-task"]);
  });

  it("is pruned from board state with the activity log, after 14 days", async () => {
    const clock = { now: NOW };
    const store = new MemoryState();
    const state = new BoardStateService(store, () => clock.now);
    await state.update((s) => {
      s.inboxSeen.old = ago(15 * DAY);
      s.inboxSeen.recent = ago(13 * DAY);
    });
    expect(Object.keys(store.value.inboxSeen)).toEqual(["recent"]);
  });

  it("prunes applied and ignored suggestions from board state after 14 days, like Seen marks", async () => {
    const store = new MemoryState();
    const state = new BoardStateService(store, () => NOW);
    await state.update((s) => {
      s.suggestionsDone.old = ago(15 * DAY);
      s.suggestionsDone.recent = ago(13 * DAY);
    });
    expect(store.value.suggestionsDone).toEqual({ recent: ago(13 * DAY) });
    expect((await boardExtras(state)).suggestionsDone).toEqual({ recent: ago(13 * DAY) });
  });
});

// ---------------------------------------------------------------- the board, end to end

const SECRET = newSecret();
const KEY = base32Decode(SECRET)!;

class MemoryState implements VersionedStore<BoardState> {
  value = emptyBoardState();
  generation = 1;
  async load() {
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: BoardState, generation: string) {
    if (generation !== String(this.generation)) return null;
    this.value = structuredClone(value);
    return String(++this.generation);
  }
}

/** The activity log as the board reads it. */
class FakeActivity {
  records: ActivityRecord[] = [];
  failWith: Error | null = null;
  reads = 0;
  constructor(private readonly now: () => Date = () => NOW) {}
  /** What the board's actions write (only when setup asks for it). */
  async record(entries: ActivityEntry[]) {
    for (const e of entries) this.records.push({ id: `r${this.records.length + 1}`, at: this.now().toISOString(), ...e });
  }
  async list(options: { since?: Date } = {}) {
    this.reads++;
    if (this.failWith) throw this.failWith;
    const since = options.since?.getTime() ?? -Infinity;
    return this.records.filter((r) => Date.parse(r.at) >= since);
  }
}

function setup(options: { islands?: IslandsAsset | null; recordActions?: boolean } = {}) {
  const clock = { now: NOW };
  const now = () => clock.now;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const stateObject = new MemoryState();
  const state = new BoardStateService(stateObject, now);
  const activity = new FakeActivity(now);
  const data = new BoardDataService({ tasks, calendar, timeZone: TZ, log, now, extras: () => boardExtras(state) });
  const actions = new BoardActions({
    tasks, calendar, state, log, now, onChange: () => data.clear(), timeZone: TZ, ...(options.recordActions ? { activity } : {}),
  });
  const app = createApp({
    board: {
      auth: new BoardAuth({ state, totpKey: KEY, log, now }),
      data,
      actions,
      log,
      now,
      timeZone: TZ,
      islands: options.islands === undefined ? null : options.islands,
      activity,
    },
  });
  async function pair() {
    const c = totp(KEY, clock.now);
    const res = await app.request("/board/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ name: "Kitchen", entered: c.slice(0, 5), key: c[5]! }).toString(),
    });
    return /fb_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  }
  const get = (path: string, cookie: string) => app.request(path, { headers: { Cookie: `fb_session=${cookie}` } });
  const form = (path: string, fields: Record<string, string>, cookie: string) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
      body: new URLSearchParams({ _csrf: csrfTokenFor(cookie), ...fields }).toString(),
    });
  const api = (action: string, body: unknown, cookie: string) =>
    app.request(`/board/api/actions/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Cookie: `fb_session=${cookie}`, "X-CSRF-Token": csrfTokenFor(cookie) },
      body: JSON.stringify(body),
    });
  /** Moves past the board's 30-second cache. */
  const tick = (ms = 31_000) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  return { app, tasks, calendar, state, stateObject, activity, log, clock, pair, get, form, api, tick };
}

/** The Inbox section of a Home page. */
const inboxOf = (html: string) => /<section class="panel inbox" id="inbox"[\s\S]*?<\/section>/.exec(html)?.[0] ?? "";
const rowsIn = (html: string) => [...html.matchAll(/<li id="(inbox-)?(task|event)-[^"]*" class="irow[^"]*">/g)].length;

describe("the Inbox on Home", () => {
  it("works with JavaScript off: plain forms for Keep, Remove, Done and Seen", async () => {
    const s = setup();
    const cookie = await s.pair();
    const check = await s.tasks.add(task({ title: "Bring a bag", dueDate: "2026-12-01" }), { proposed: true });
    const sortOut = await s.tasks.add(task({ title: "Sort out: email", project: "Admin", notes: "Family Board couldn't read this email after 3 tries, so it needs a person." }), { proposed: true });
    const swim = await s.tasks.add(task({ title: "Swimming kit" }), { proposed: false });
    s.activity.records.push(rec({ action: "added", item: itemOf(swim), source: { type: "voice", label: "Said by Sam (Alexa)" } }));
    const html = await (await s.get("/board", cookie)).text();
    const box = inboxOf(html);
    expect(box).toContain('<h2 id="h-inbox">Inbox</h2>');
    expect(box).toContain('<span class="isum">2 need you · 1 new or changed</span>');
    expect(box).not.toContain("data-island");
    expect(box).toMatch(new RegExp(`<li id="inbox-task-${check.id}" class="irow ask"><span class="ilabel ilabel-amber">Check new task</span>`));
    expect(box).toContain('action="/board/actions/confirm"');
    expect(box).toContain('name="from" value="inbox"');
    expect(box).toContain('action="/board/actions/dismiss"');
    expect(box).toMatch(new RegExp(`<li id="inbox-task-${sortOut.id}"[^>]*><span class="ilabel ilabel-amber">Couldn&#39;t read</span>`));
    expect(box).toContain('action="/board/actions/complete"');
    expect(box).toContain('<span class="ilabel ilabel-green">New</span>');
    expect(box).toContain('action="/board/actions/inbox-seen"');
    expect(box).toContain("Said by Sam (Alexa) · today 19:29");
    // The Needs sorting sub-section is gone from To do.
    expect(html).not.toContain("Needs sorting");
    // Read once for the page.
    expect(s.activity.reads).toBe(1);
  });

  it("isn't on Home at all when there's nothing in it", async () => {
    const s = setup();
    const html = await (await s.get("/board", await s.pair())).text();
    expect(inboxOf(html)).toBe("");
    expect(html).not.toContain('id="h-inbox"');
    expect(html).toContain('id="h-todo"');
  });

  it("goes first whenever there's anything in it, news included", async () => {
    const newsOnly = setup();
    const swim = await newsOnly.tasks.add(task({ title: "Swimming kit" }), { proposed: false });
    newsOnly.activity.records.push(rec({ action: "added", item: itemOf(swim), source: { type: "voice", label: "Said by Sam (Alexa)" } }));
    const news = await (await newsOnly.get("/board", await newsOnly.pair())).text();
    expect(news.indexOf('id="h-inbox"')).toBeGreaterThan(-1);
    expect(news.indexOf('id="h-inbox"')).toBeLessThan(news.indexOf('id="h-week"'));

    const asking = setup();
    await asking.tasks.add(task({ title: "Bring a bag", dueDate: "2026-12-01" }), { proposed: true });
    const ask = await (await asking.get("/board", await asking.pair())).text();
    expect(ask.indexOf('id="h-inbox"')).toBeGreaterThan(-1);
    expect(ask.indexOf('id="h-inbox"')).toBeLessThan(ask.indexOf('id="h-week"'));
    expect(ask.match(/id="h-inbox"/g)).toHaveLength(1);
  });

  it("shows 3 rows, then all of them with ?inbox=all, then back to 3", async () => {
    const s = setup();
    const cookie = await s.pair();
    for (const title of ["One", "Two", "Three", "Four", "Five"]) await s.tasks.add(task({ title }), { proposed: true });
    const short = await (await s.get("/board", cookie)).text();
    expect(rowsIn(inboxOf(short))).toBe(INBOX_PREVIEW);
    expect(inboxOf(short)).toContain('<a class="more" href="/board?inbox=all#inbox">Show all 5</a>');
    expect(short).toContain('<noscript><meta http-equiv="refresh" content="60"/>');

    const all = await (await s.get("/board?inbox=all", cookie)).text();
    expect(rowsIn(inboxOf(all))).toBe(5);
    expect(inboxOf(all)).toContain('<a class="more" href="/board#inbox">Show fewer</a>');
    // The page's own refresh goes back to the short list.
    expect(all).toContain('<noscript><meta http-equiv="refresh" content="60;url=/board"/>');
  });

  it("still shows what needs you if the activity log can't be read, warning without titles", async () => {
    const s = setup();
    const cookie = await s.pair();
    await s.tasks.add(task({ title: "Jo's secret costume" }), { proposed: true });
    s.activity.failWith = new Error("GCS said no about Jo's secret costume");
    const res = await s.get("/board", cookie);
    expect(res.status).toBe(200);
    expect(inboxOf(await res.text())).toContain("Check new task");
    const warning = s.log.lines.find((l) => l.message === "board.inbox_log_unavailable");
    expect(warning?.severity).toBe("WARNING");
    expect(JSON.stringify(s.log.lines)).not.toContain("secret costume");
  });

  it("keeps a Proposed item on Keep, saying Kept with an Undo that puts it back to check", async () => {
    const s = setup();
    const cookie = await s.pair();
    const bag = await s.tasks.add(task({ title: "Bring a bag" }), { proposed: true });
    const kept = await s.form("/board/actions/confirm", { kind: "task", id: bag.id, back: "", from: "inbox" }, cookie);
    expect(kept.headers.get("location")).toBe(`/board?msg=kept&unconfirm=${bag.id}&kind=task`);
    expect(s.tasks.tasks[0]!.proposed).toBe(false);

    const page = await (await s.get(kept.headers.get("location")!, cookie)).text();
    expect(page).toContain("Kept.");
    expect(page).toMatch(/<form method="post" action="\/board\/actions\/unconfirm" class="inline">[\s\S]*?name="kind" value="task"/);

    const undone = await s.form("/board/actions/unconfirm", { kind: "task", id: bag.id, back: "" }, cookie);
    expect(undone.headers.get("location")).toBe("/board?msg=done");
    expect(s.tasks.tasks[0]!.proposed).toBe(true);
  });

  it("undoes Keep only within 10 minutes, and only for what was kept on the board", async () => {
    const s = setup();
    const cookie = await s.pair();
    const bag = await s.tasks.add(task({ title: "Bring a bag" }), { proposed: true });
    const other = await s.tasks.add(task({ title: "Never kept here" }), { proposed: false });
    expect(await (await s.api("unconfirm", { kind: "task", id: other.id }, cookie)).json()).toMatchObject({ ok: false, outcome: "too-late" });
    expect(s.tasks.tasks[1]!.proposed).toBe(false);

    const res = await s.api("confirm", { kind: "task", id: bag.id }, cookie);
    expect(await res.json()).toEqual({ ok: true, outcome: "done", undo: { action: "unconfirm", id: bag.id, kind: "task" } });
    s.tick(10 * 60_000 + 1000);
    expect(await (await s.api("unconfirm", { kind: "task", id: bag.id }, cookie)).json()).toMatchObject({ outcome: "too-late" });
    expect(s.tasks.tasks[0]!.proposed).toBe(false);
  });

  it("undoes Keep on an event too", async () => {
    const s = setup();
    const cookie = await s.pair();
    const fair = await s.calendar.add(event({ title: "Christmas fair", date: "2026-12-05" }), { proposed: true });
    await s.api("confirm", { kind: "event", id: fair.id }, cookie);
    expect(s.calendar.events[0]!.proposed).toBe(false);
    expect(await (await s.api("unconfirm", { kind: "event", id: fair.id }, cookie)).json()).toMatchObject({ ok: true, outcome: "done" });
    expect(s.calendar.events[0]!.proposed).toBe(true);
  });

  it("undoes Remove on a task: it's re-opened, the comment stays, and it's back to check", async () => {
    const s = setup();
    const cookie = await s.pair();
    const bag = await s.tasks.add(task({ title: "Bring a bag" }), { proposed: true });
    const res = await s.api("dismiss", { kind: "task", id: bag.id }, cookie);
    expect(await res.json()).toEqual({ ok: true, outcome: "done", undo: { action: "undismiss", id: bag.id, kind: "task" } });
    expect(s.tasks.tasks[0]!.completed).toBe(true);
    expect(await (await s.api("undismiss", { kind: "task", id: bag.id }, cookie)).json()).toMatchObject({ ok: true, outcome: "done" });
    expect(s.tasks.tasks[0]!.completed).toBe(false);
    expect(s.tasks.comments).toHaveLength(1);
    // Used up: a second Undo has nothing to undo.
    expect(await (await s.api("undismiss", { kind: "task", id: bag.id }, cookie)).json()).toMatchObject({ outcome: "too-late" });
  });

  it("undoes Remove on an event by taking it out of the bin", async () => {
    const s = setup();
    const cookie = await s.pair();
    const fair = await s.calendar.add(event({ title: "Christmas fair", date: "2026-12-05" }), { proposed: true });
    const res = await s.api("dismiss", { kind: "event", id: fair.id }, cookie);
    expect(await res.json()).toMatchObject({ undo: { action: "undismiss", id: fair.id, kind: "event" } });
    expect(s.calendar.events).toHaveLength(0);
    expect(await (await s.api("undismiss", { kind: "event", id: fair.id }, cookie)).json()).toMatchObject({ ok: true, outcome: "done" });
    expect(s.calendar.events).toMatchObject([{ id: fair.id, proposed: true }]);
  });

  it("undoes Remove only within 10 minutes, and only for what was removed on the board", async () => {
    const s = setup();
    const cookie = await s.pair();
    const bag = await s.tasks.add(task({ title: "Bring a bag" }), { proposed: true });
    const mine = s.tasks.addByPerson(task({ title: "Granny's present" }));
    mine.completed = true;
    expect(await (await s.api("undismiss", { kind: "task", id: mine.id }, cookie)).json()).toMatchObject({ outcome: "too-late" });
    expect(mine.completed).toBe(true);
    await s.api("dismiss", { kind: "task", id: bag.id }, cookie);
    s.tick(10 * 60_000 + 1000);
    expect(await (await s.api("undismiss", { kind: "task", id: bag.id }, cookie)).json()).toMatchObject({ outcome: "too-late" });
    expect(s.tasks.tasks.find((t) => t.id === bag.id)!.completed).toBe(true);
  });

  it("offers the Undo after Remove without scripts", async () => {
    const s = setup();
    const cookie = await s.pair();
    const bag = await s.tasks.add(task({ title: "Bring a bag" }), { proposed: true });
    const gone = await s.form("/board/actions/dismiss", { kind: "task", id: bag.id, back: "" }, cookie);
    expect(gone.headers.get("location")).toBe(`/board?msg=removed&undismiss=${bag.id}&kind=task`);
    const page = await (await s.get(gone.headers.get("location")!, cookie)).text();
    expect(page).toContain("Removed.");
    expect(page).toContain('action="/board/actions/undismiss"');
  });

  it("removes Family Board's items with the usual checks, refusing a person's", async () => {
    const s = setup();
    const cookie = await s.pair();
    const ours = await s.tasks.add(task({ title: "Ours" }), { proposed: true });
    const theirs = s.tasks.addByPerson(task({ title: "Theirs" }));
    theirs.proposed = true;
    const html = inboxOf(await (await s.get("/board", cookie)).text());
    // A person's item gets no Remove at all.
    const theirsRow = new RegExp(`<li id="inbox-task-${theirs.id}"[\\s\\S]*?</li>`).exec(html)![0];
    expect(theirsRow).not.toContain("Remove");
    expect((await s.form("/board/actions/dismiss", { kind: "task", id: theirs.id, back: "" }, cookie)).headers.get("location")).toBe("/board?msg=not-allowed");
    expect(s.tasks.tasks.find((x) => x.id === theirs.id)!.completed).toBe(false);
    expect((await s.form("/board/actions/dismiss", { kind: "task", id: ours.id, back: "" }, cookie)).headers.get("location")).toBe(`/board?msg=removed&undismiss=${ours.id}&kind=task`);
    expect(s.tasks.tasks.find((x) => x.id === ours.id)!.completed).toBe(true);
  });

  it("marks one row Seen, for every screen, writing only board state", async () => {
    const s = setup();
    const cookie = await s.pair();
    const swim = await s.tasks.add(task({ title: "Swimming kit" }), { proposed: false });
    const r1 = rec({ action: "added", item: itemOf(swim), at: ago(DAY) });
    s.activity.records.push(r1);
    const before = JSON.stringify(s.tasks.tasks);
    const res = await s.form("/board/actions/inbox-seen", { records: r1.id, back: "" }, cookie);
    expect(res.headers.get("location")).toBe("/board?msg=seen");
    expect(Object.keys(s.stateObject.value.inboxSeen)).toEqual([r1.id]);
    expect(JSON.stringify(s.tasks.tasks)).toBe(before);
    expect(inboxOf(await (await s.get("/board", cookie)).text())).not.toContain("Swimming kit");

    // A later change shows it again.
    s.tick();
    s.activity.records.push(rec({ action: "changed", item: itemOf(swim), at: s.clock.now.toISOString(), change: { dueDate: { from: null, to: "2026-11-26" } } }));
    expect(inboxOf(await (await s.get("/board", cookie)).text())).toContain("Due: Thu 26 Nov");
  });

  it("'Seen all new' clears New and Changed, never what needs you", async () => {
    const s = setup();
    const cookie = await s.pair();
    const check = await s.tasks.add(task({ title: "Check me" }), { proposed: true });
    const a = await s.tasks.add(task({ title: "New A" }), { proposed: false });
    const b = await s.calendar.add(event({ title: "Changed B", date: "2026-11-28" }), { proposed: false });
    s.activity.records.push(
      rec({ action: "proposed", item: itemOf(check) }),
      rec({ action: "added", item: itemOf(a) }),
      rec({ action: "changed", item: itemOf(b, "event"), change: { startTime: { from: "18:00", to: "17:30" } } }),
    );
    const html = inboxOf(await (await s.get("/board", cookie)).text());
    const all = /action="\/board\/actions\/inbox-seen-all"[\s\S]*?name="records" value="([^"]*)"/.exec(html)![1]!;
    expect(all.split(",")).toHaveLength(2);
    // Even if it were sent the record of something that needs you, that row stays.
    await s.form("/board/actions/inbox-seen-all", { records: `${all},${s.activity.records[0]!.id}`, back: "" }, cookie);
    const after = inboxOf(await (await s.get("/board", cookie)).text());
    expect(after).toContain("Check me");
    expect(after).not.toContain("New A");
    expect(after).not.toContain("Changed B");
    expect(after).toContain('<span class="isum">1 needs you</span>');
  });

  it("answers the islands' JSON Seen, and refuses odd input", async () => {
    const s = setup();
    const cookie = await s.pair();
    expect(await (await s.api("inbox-seen", { records: "a1,a2" }, cookie)).json()).toEqual({ ok: true, outcome: "done" });
    expect(Object.keys(s.stateObject.value.inboxSeen).sort()).toEqual(["a1", "a2"]);
    expect((await s.api("inbox-seen-all", { records: ["a1"] }, cookie)).status).toBe(400);
    expect((await s.api("inbox-seen", { records: "a1", kind: "task" }, cookie)).status).toBe(400);
    // IDs that don't look like record IDs are ignored.
    expect(await (await s.api("inbox-seen", { records: "<script>" }, cookie)).json()).toEqual({ ok: true, outcome: "nothing-to-do" });
  });

  it("needs the CSRF token for Seen", async () => {
    const s = setup();
    const cookie = await s.pair();
    const res = await s.app.request("/board/actions/inbox-seen", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
      body: new URLSearchParams({ records: "a1" }).toString(),
    });
    expect(res.status).toBe(403);
    expect(s.stateObject.value.inboxSeen).toEqual({});
  });
});

describe("a task done before it was checked (#104)", () => {
  it("leaves the Inbox when ticked done, is recorded, and Undo of the tick brings the row back as it was", async () => {
    const s = setup({ recordActions: true });
    const cookie = await s.pair();
    const bag = await s.tasks.add(task({ title: "Bring a bag" }), { proposed: true });
    s.activity.records.push(rec({ action: "proposed", at: ago(DAY), item: itemOf(bag), source: { type: "email", label: "Email: Class letter" } }));
    const before = inboxOf(await (await s.get("/board", cookie)).text());
    expect(before).toContain("Bring a bag");
    expect(before).toContain("Email: Class letter");

    // Ticked done from Home (or Tasks: the same action).
    expect(await (await s.api("complete", { kind: "task", id: bag.id }, cookie)).json()).toMatchObject({ ok: true, outcome: "done" });
    expect(inboxOf(await (await s.get("/board", cookie)).text())).not.toContain("Bring a bag");
    expect(inboxOf(await (await s.get("/board/tasks", cookie)).text())).not.toContain("Bring a bag");
    expect(s.activity.records.at(-1)).toMatchObject({
      action: "completed", item: { kind: "task", id: bag.id }, source: { type: "board", label: "Kitchen" }, reason: "Done before it was checked",
    });

    // Undo within 10 minutes: the row is back, still from the email.
    expect(await (await s.api("undo", { kind: "task", id: bag.id }, cookie)).json()).toMatchObject({ ok: true, outcome: "done" });
    expect(inboxOf(await (await s.get("/board", cookie)).text())).toBe(before);
    expect(s.activity.records.at(-1)).toMatchObject({ action: "reopened", item: { kind: "task", id: bag.id } });

    expect(JSON.stringify(s.log.lines)).not.toContain("Bring a bag");
  });

  it("records nothing when a task that isn't waiting to be checked is ticked", async () => {
    const s = setup({ recordActions: true });
    const cookie = await s.pair();
    const milk = await s.tasks.add(task({ title: "Pay for the trip" }), { proposed: false });
    await s.api("complete", { kind: "task", id: milk.id }, cookie);
    await s.api("undo", { kind: "task", id: milk.id }, cookie);
    expect(s.activity.records).toEqual([]);
  });

  for (const [button, action] of [["Keep", "confirm"], ["Remove", "dismiss"]] as const) {
    it(`says "This was already done" on ${button} of a task already completed or gone, and the row goes`, async () => {
      const s = setup({ recordActions: true });
      const cookie = await s.pair();
      const bag = await s.tasks.add(task({ title: "Bring a bag" }), { proposed: true });
      const html = await (await s.get("/board", cookie)).text();
      expect(inboxOf(html)).toContain("Bring a bag");
      await s.tasks.complete(bag.id); // In Todoist itself, say.

      expect(await (await s.api(action, { kind: "task", id: bag.id }, cookie)).json()).toEqual({ ok: true, outcome: "already-done" });
      const res = await s.form(`/board/actions/${action}`, { kind: "task", id: bag.id, back: "", from: "inbox" }, cookie);
      expect(res.headers.get("location")).toBe("/board?msg=already-done");
      const page = await (await s.get(res.headers.get("location")!, cookie)).text();
      expect(page).toContain("This was already done.");
      expect(inboxOf(page)).not.toContain("Bring a bag");
      // Nothing was written: no reopen, no comment, no record.
      expect(s.tasks.tasks[0]).toMatchObject({ completed: true, proposed: true });
      expect(s.activity.records).toEqual([]);
      expect(JSON.stringify(s.log.lines)).not.toContain("Bring a bag");
    });
  }
});

describe("To check on Tasks, and old links", () => {
  it("shows the same rows that need you, under the old #sorting anchor and row anchors", async () => {
    const s = setup();
    const cookie = await s.pair();
    const bag = await s.tasks.add(task({ title: "Bring a bag" }), { proposed: true });
    const swim = await s.tasks.add(task({ title: "Swimming kit", project: "Home" }), { proposed: false });
    s.activity.records.push(rec({ action: "added", item: itemOf(swim) }));
    const html = await (await s.get("/board/tasks", cookie)).text();
    const section = /<section class="panel" id="sorting"[\s\S]*?<\/section>/.exec(html)![0];
    expect(section).toContain('<h2 id="h-sorting">To check</h2>');
    expect(section).toContain(`<li id="task-${bag.id}" class="irow ask">`);
    expect(section).toContain("Keep it?");
    expect(section).toContain('name="back" value="/tasks"');
    // New rows stay on Home.
    expect(section).not.toContain("Swimming kit");
  });
});

// ---------------------------------------------------------------- the island over a real page

describe("the inbox island", () => {
  it("mounts from the real bundle over Home, replacing the forms", async () => {
    const built = await buildIslands();
    const s = setup({ islands: { file: built.file, code: built.code } });
    const cookie = await s.pair();
    for (const title of ["One", "Two", "Three", "Four"]) await s.tasks.add(task({ title }), { proposed: true });
    const html = await (await s.get("/board", cookie)).text();
    expect(html).toContain('<div data-island="inbox">');
    const dom = new JSDOM(html.replace(/<script src="[^"]+" nonce="[^"]+"><\/script>/, ""), { runScripts: "outside-only", url: "https://board.example/board" });
    try {
      dom.window.eval(built.code);
      const doc = dom.window.document;
      expect(doc.querySelector("[data-island=inbox]")!.getAttribute("data-island-mounted")).toBe("1");
      expect(doc.querySelector('[data-island=inbox] form[action^="/board/actions/"]')).toBeNull();
      expect(doc.querySelectorAll("#inbox .irow")).toHaveLength(3);
      expect(doc.querySelector('#inbox button[aria-label="Keep: Four"]')).not.toBeNull();
      expect(doc.querySelector("#inbox button.more")!.textContent).toBe("Show all 4");
    } finally {
      dom.window.close();
    }
  }, 60_000);
});

// ---------------------------------------------------------------- colours

/** WCAG relative luminance and contrast. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

describe("Inbox label colours", () => {
  for (const [tone, modes] of Object.entries(INBOX_LABEL_COLOURS)) {
    for (const [mode, c] of Object.entries(modes)) {
      it(`${tone} is at least 4.5:1 by ${mode}`, () => {
        expect(contrast(c.fg, c.bg)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});

// ---------------------------------------------------------------- couldn't add (#117)

describe("Couldn't add rows", () => {
  const failed = (o: Partial<ActivityRecord> = {}) =>
    rec({
      action: "failed",
      item: { kind: "event", id: "", title: "Year 2 trip" },
      where: { date: "2026-12-03", time: "09:00" },
      source: { type: "share", label: "Shared by Sam (PDF)" },
      ...o,
    });

  it("shows an item a shared file couldn't add, from the record alone, as needing a person", () => {
    const r = failed();
    const box = inbox([], [], [r]);
    expect(box.needYou).toBe(1);
    const [entry] = box.entries;
    expect(entry!.type).toBe("couldnt-add");
    expect(INBOX_LABELS["couldnt-add"]).toBe("Couldn't add");
    const row = view(entry!);
    expect(row.title).toBe("Year 2 trip");
    expect(row.where).toBe("Calendar · Thu 3 Dec, 09:00");
    expect(row.question).toContain("Share it again");
    expect(row.source).toContain("Shared by Sam (PDF)");
    // Seen is the only button: there's no item to keep, remove, complete or change.
    expect(row).toMatchObject({ seen: true, keep: false, remove: false, done: false, changeHref: null, records: [r.id] });
  });

  it("gives each failed item its own row, and a task says where it would have gone", () => {
    const box = inbox([], [], [
      failed(),
      failed({ item: { kind: "task", id: "", title: "Buy a card" }, where: { project: "Kids", due: "2026-12-01" } }),
    ]);
    expect(box.entries.map((x) => x.type)).toEqual(["couldnt-add", "couldnt-add"]);
    expect(box.entries.map((x) => view(x).where)).toContain("Kids · due Tue 1 Dec");
  });

  it("goes once the same item is added by sharing again", () => {
    const again = rec({ action: "added", at: ago(1000), item: { kind: "event", id: "ev9", title: "Year 2 trip" } });
    const box = inbox([], [], [failed({ at: ago(60_000) }), again]);
    expect(box.entries.filter((x) => x.type === "couldnt-add")).toEqual([]);
  });

  it("goes once Seen, and after 7 days", () => {
    const r = failed();
    expect(inbox([], [], [r], { [r.id]: ago(1000) }).entries).toEqual([]);
    expect(inbox([], [], [failed({ at: ago((INBOX_DAYS + 1) * DAY) })]).entries).toEqual([]);
  });
});

describe("an event over several days in the Inbox (#228)", () => {
  it("says its first and last day", () => {
    expect(dayDates("2026-12-27", "2026-12-29")).toBe("Sun 27 Dec to Tue 29 Dec");
    expect(dayDates("2026-12-27", null)).toBe("Sun 27 Dec");
    const item = { kind: "event", date: "2026-12-27", lastDate: "2026-12-29", time: null, reason: null } as unknown as InboxEntry["item"];
    expect(whereLine(item)).toBe("Calendar · Sun 27 Dec to Tue 29 Dec");
    expect(question({ type: "check-event", item })).toBe("Added to the calendar for Sun 27 Dec to Tue 29 Dec. Keep it?");
  });
});
