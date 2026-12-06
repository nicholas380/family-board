import { describe, expect, it } from "vitest";
import { ActivityLog, type ActivityRecord } from "../src/activity/log.js";
import { createApp } from "../src/app.js";
import { RateLimiter } from "../src/auth/rateLimit.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth, csrfTokenFor } from "../src/board/auth.js";
import { BoardChanges, CHANGE_PREVIEWS_PER_HOUR, checkAnswer } from "../src/board/change.js";
import { BoardDataService } from "../src/board/data.js";
import { buildInbox } from "../src/board/inbox.js";
import { boardExtras, BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { applyChanges, mayChange, planEventChange } from "../src/changes/engine.js";
import type { BoardChangeAnswer } from "../src/domain/types.js";
import { parse } from "../src/integrations/eventDescription.js";
import { CREATED_BY_MARKER, ExtractionError, type BoardChangeItem, type BoardChangeProposer } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { event, FakeCalendarStore, FakeTaskStore, task, withoutTapFeedback } from "./fakes.js";

const TZ = "Europe/London";
// Tuesday 24 November 2026, 10:00 in London.
const NOW = new Date("2026-11-24T10:00:00Z");
const KEY = base32Decode(newSecret())!;

/** Claude's answer: nothing changes unless said. */
function ans(o: Partial<BoardChangeAnswer> = {}): BoardChangeAnswer {
  return {
    understood: true, reason: "Changed.", title: null, date: null, startTime: null, endTime: null,
    location: null, details: null, moreDetails: undefined, dueDate: null, ...o,
  };
}

/** Fake Claude: answers from a function of what it was shown. */
class FakeProposer implements BoardChangeProposer {
  calls: { item: BoardChangeItem; text: string }[] = [];
  constructor(public answer: (text: string, item: BoardChangeItem) => BoardChangeAnswer | Error = () => ans()) {}
  async propose(request: { item: BoardChangeItem; text: string }) {
    this.calls.push(request);
    const a = this.answer(request.text, request.item);
    if (a instanceof Error) throw a;
    return a;
  }
}

class MemoryObject<T> implements VersionedStore<T> {
  generation = 1;
  constructor(public value: T) {}
  async load() {
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: T, generation: string) {
    if (generation !== String(this.generation)) return null;
    this.value = structuredClone(value);
    return String(++this.generation);
  }
}

function setup(answer?: ConstructorParameters<typeof FakeProposer>[0]) {
  const clock = { now: NOW };
  const now = () => clock.now;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const state = new BoardStateService(new MemoryObject(emptyBoardState()) as VersionedStore<BoardState>, now);
  let n = 0;
  const activityStore = new MemoryObject<ActivityRecord[]>([]);
  const activity = new ActivityLog({ store: activityStore, log, now, newId: () => `a${++n}` });
  const proposer = new FakeProposer(answer);
  const data = new BoardDataService({ tasks, calendar, timeZone: TZ, log, now, extras: () => boardExtras(state) });
  const changes = new BoardChanges({
    tasks, calendar, state, proposer, log, timeZone: TZ, now, activity,
    limiter: new RateLimiter(CHANGE_PREVIEWS_PER_HOUR, 60 * 60_000, () => clock.now.getTime()),
    onChange: () => data.clear(),
  });
  const app = createApp({
    board: {
      auth: new BoardAuth({ state, totpKey: KEY, log, now }),
      data,
      actions: new BoardActions({ tasks, calendar, state, log, now, onChange: () => data.clear(), timeZone: TZ }),
      log, now, timeZone: TZ, activity, changes,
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
  const api = async (action: string, body: unknown, cookie: string) => {
    const res = await app.request(`/board/api/actions/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Cookie: `fb_session=${cookie}`, "X-CSRF-Token": csrfTokenFor(cookie) },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const get = (path: string, cookie: string) => app.request(path, { headers: { Cookie: `fb_session=${cookie}` } });
  const form = (path: string, fields: Record<string, string>, cookie: string) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
      body: new URLSearchParams({ _csrf: csrfTokenFor(cookie), ...fields }).toString(),
    });
  const later = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  return { app, tasks, calendar, state, activity, activityStore, proposer, log, clock, pair, api, get, form, later };
}

/** A person's swimming lesson, 14:00 to 15:00 on Friday. */
const swimming = () => event({ title: "Swimming", date: "2026-11-27", startTime: "14:00", endTime: "15:00", location: null, details: "Bring goggles" });
const halfHourLater = ans({ startTime: "14:30", endTime: "15:30", reason: "Moved 30 minutes later." });

// ---------------------------------------------------------------- preview

describe("Preview", () => {
  it("shows before and after, and writes nothing", async () => {
    const s = setup(() => ans({ startTime: "14:30", endTime: "15:30", location: "Leisure centre" }));
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const before = structuredClone(s.calendar.events);
    const { status, json } = await s.api("change-preview", { kind: "event", id: swim.id, text: "half an hour later at the leisure centre" }, cookie);
    expect(status).toBe(200);
    expect(json.preview.lines).toEqual([
      { label: "Time", from: "14:00", to: "14:30" },
      { label: "Ends", from: "15:00", to: "15:30" },
      { label: "Place", from: "(none)", to: "Leisure centre" },
    ]);
    expect(json.preview.token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(s.calendar.events).toEqual(before);
    expect(s.calendar.edits).toEqual([]);
    // Claude saw the item and the text, once.
    expect(s.proposer.calls).toEqual([
      { item: { kind: "event", title: "Swimming", date: "2026-11-27", startTime: "14:00", endTime: "15:00", location: null, details: "Bring goggles", project: null }, text: "half an hour later at the leisure centre" },
    ]);
  });

  it("refuses an item that doesn't exist, without asking Claude", async () => {
    const s = setup();
    const cookie = await s.pair();
    const { status, json } = await s.api("change-preview", { kind: "event", id: "nope", text: "move to Friday" }, cookie);
    expect(status).toBe(404);
    expect(json.outcome).toBe("not-found");
    expect(s.proposer.calls).toHaveLength(0);
  });

  it("isn't for Shopping", async () => {
    const s = setup();
    const cookie = await s.pair();
    const milk = await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });
    expect((await s.api("change-preview", { kind: "task", id: milk.id, text: "oat milk" }, cookie)).json.outcome).toBe("not-allowed");
    expect(s.proposer.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- refusals

describe("refusals", () => {
  const refuses = (reason: string) => () => ans({ understood: false, reason });

  for (const [text, reason] of [
    ["delete this", "I can only change this item's title, date, time, place or details."],
    ["add a second one on Saturday", "I can't add items, only change this one."],
    ["move the dentist to Friday instead", "That's about a different item."],
  ] as const) {
    it(`"${text}": says why and changes nothing`, async () => {
      const s = setup(refuses(reason));
      const cookie = await s.pair();
      const swim = s.calendar.addByPerson(swimming());
      const { status, json } = await s.api("change-preview", { kind: "event", id: swim.id, text }, cookie);
      expect(status).toBe(422);
      expect(json).toEqual({ ok: false, outcome: "not-understood", reason });
      expect(s.calendar.edits).toEqual([]);
      expect((await s.state.read()).pendingChanges).toEqual({});
    });
  }

  it("refuses text over 300 characters, and empty text, without asking Claude", async () => {
    const s = setup();
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    expect((await s.api("change-preview", { kind: "event", id: swim.id, text: "x".repeat(301) }, cookie)).status).toBe(400);
    expect((await s.api("change-preview", { kind: "event", id: swim.id, text: "   " }, cookie)).status).toBe(400);
    expect(s.proposer.calls).toHaveLength(0);
  });

  it("says so when Claude can't be reached", async () => {
    const s = setup(() => new ExtractionError("timeout"));
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    expect((await s.api("change-preview", { kind: "event", id: swim.id, text: "later" }, cookie)).json.outcome).toBe("failed");
  });

  describe("checking Claude's answer in code", () => {
    const ev: BoardChangeItem = { kind: "event", title: "Swimming", date: "2026-11-27", startTime: "14:00", endTime: "15:00", location: null, details: "", project: null };
    const allDay: BoardChangeItem = { ...ev, startTime: null, endTime: null };
    const tk: BoardChangeItem = { kind: "task", title: "Book bag", date: "2026-11-26", startTime: null, endTime: null, location: null, details: "", project: "Kids" };
    const today = "2026-11-24";

    it("refuses an end before the start", () => {
      expect(checkAnswer(ev, ans({ endTime: "13:00" }), today)).toEqual({ ok: false, reason: "The end would be before the start." });
    });
    it("lets an event over several days, or one ending at midnight, end earlier in the day than it starts (#226)", () => {
      const trip: BoardChangeItem = { ...ev, startTime: "17:00", endTime: "10:00", lastDate: "2026-11-30" };
      expect(checkAnswer(trip, ans({ title: "Horse holiday" }), today)).toMatchObject({ ok: true });
      expect(checkAnswer(trip, ans({ endTime: "09:00" }), today)).toMatchObject({ ok: true });
      expect(checkAnswer(ev, ans({ startTime: "22:00", endTime: "00:00" }), today)).toMatchObject({ ok: true });
      const stored = {
        id: "e1", title: "Horse holiday", date: "2026-11-27", lastDate: "2026-11-30", startTime: "17:00", endTime: "10:00",
        location: null, about: null, details: "", proposed: false, createdByService: false, createdAt: null, updatedAt: null, forEventId: null,
      };
      const none = { title: null, date: null, startTime: null, endTime: null, location: null, details: null, dueDate: null };
      const planned = planEventChange(stored, { ...none, title: "C horse holiday" })!;
      expect(planned.next).toMatchObject({ startTime: "17:00", endTime: "10:00" });
    });
    it("gives an all-day event a time only with a start", () => {
      expect(checkAnswer(allDay, ans({ endTime: "16:00" }), today)).toMatchObject({ ok: false });
      expect(checkAnswer(allDay, ans({ startTime: "15:00", endTime: "16:00" }), today)).toMatchObject({ ok: true });
    });
    it("refuses a date far away", () => {
      expect(checkAnswer(ev, ans({ date: "2031-01-01" }), today)).toMatchObject({ ok: false });
      expect(checkAnswer(ev, ans({ date: "2026-12-04" }), today)).toMatchObject({ ok: true });
    });
    it("gives a task no time or place", () => {
      expect(checkAnswer(tk, ans({ startTime: "09:00", location: "School" }), today)).toEqual({
        ok: false, reason: "A task has no time or place. I can change its title, due date or details.",
      });
      // A date for a task is its due date.
      expect(checkAnswer(tk, ans({ date: "2026-11-27" }), today)).toMatchObject({ ok: true, changes: { dueDate: "2026-11-27", date: null } });
    });
  });
});

// ---------------------------------------------------------------- apply

/** Preview then Apply; returns the Undo token. */
async function previewAndApply(s: ReturnType<typeof setup>, cookie: string, kind: "task" | "event", id: string, text = "half an hour later") {
  const preview = await s.api("change-preview", { kind, id, text }, cookie);
  expect(preview.json.outcome).toBe("done");
  const applied = await s.api("change-apply", { kind, id: preview.json.preview.token }, cookie);
  return applied;
}

describe("Apply", () => {
  it("changes a person's event through the engine, with a history line and an activity record, keeping it theirs", async () => {
    const s = setup(() => halfHourLater);
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const { json } = await previewAndApply(s, cookie, "event", swim.id);
    expect(json).toMatchObject({ ok: true, outcome: "done", undo: { action: "change-undo" } });

    const after = s.calendar.events[0]!;
    expect(after).toMatchObject({ startTime: "14:30", endTime: "15:30", createdByService: false, proposed: false });
    expect(after.details).not.toContain(CREATED_BY_MARKER);
    const d = parse(after.details);
    expect(d.details).toBe("Bring goggles");
    expect(d.history).toEqual(["Changed on the board (Kitchen) 2026-11-24: was start 14:00, end 15:00."]);

    const [record] = s.activityStore.value;
    expect(record).toMatchObject({
      action: "changed",
      item: { kind: "event", id: swim.id },
      source: { type: "board", label: "Kitchen" },
      change: { startTime: { from: "14:00", to: "14:30" }, endTime: { from: "15:00", to: "15:30" } },
    });
    expect(record).not.toHaveProperty("reason");
  });

  it("changes a person's task: title, due date and its own text, keeping its other lines", async () => {
    const s = setup(() => ans({ title: "Book the boiler service (Gas Co)", dueDate: "2026-11-30", moreDetails: "Ring after 9" }));
    const cookie = await s.pair();
    const boiler = s.tasks.addByPerson(task({ title: "Book the boiler service", project: "Home", dueDate: null, notes: "Number on the fridge" }));
    expect((await previewAndApply(s, cookie, "task", boiler.id, "it's Gas Co, by Monday, ring after 9")).json.outcome).toBe("done");
    const after = s.tasks.tasks[0]!;
    expect(after).toMatchObject({ title: "Book the boiler service (Gas Co)", dueDate: "2026-11-30", createdByService: false, proposed: false });
    expect(after.notes).toBe(
      'Number on the fridge\nRing after 9\nChanged on the board (Kitchen) 2026-11-24: was title "Book the boiler service", due no date, details "Number on the fridge".',
    );
  });

  it("the same change from email is still refused for a person's items", async () => {
    const s = setup();
    const swim = s.calendar.addByPerson(swimming());
    const checks: string[] = [];
    const result = await applyChanges({
      source: "email",
      extraction: { updates: [{ ref: "E1", changes: { ...halfHourLater, moreDetails: undefined }, reason: "Letter says 2.30" }], cancellations: [] },
      refs: new Map([["E1", { kind: "event", id: swim.id, title: "Swimming" }]]),
      trusted: true, unknownItem: "an item", activitySource: { type: "email", label: "Letter" }, today: "2026-11-24",
      tasks: s.tasks, calendar: s.calendar, addCheck: async (title) => void checks.push(title), dedupKeys: new Set(),
      proposed: () => false, eventDetails: () => "", log: s.log,
    });
    expect(result.updated).toBe(0);
    expect(result.checks).toBe(1);
    expect(s.calendar.events[0]).toMatchObject({ startTime: "14:00", endTime: "15:00" });
  });

  it("decides who may change what by the source, explicitly", () => {
    const persons = { createdByService: false };
    const ours = { createdByService: true };
    expect(mayChange("board", persons)).toBe(true);
    expect(mayChange("board", ours)).toBe(true);
    expect(mayChange("email", persons)).toBe(false);
    expect(mayChange("share", persons)).toBe(false);
    expect(mayChange("email", ours)).toBe(true);
  });

  it("refuses if the item changed since the preview", async () => {
    const s = setup(() => halfHourLater);
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const preview = await s.api("change-preview", { kind: "event", id: swim.id, text: "half an hour later" }, cookie);
    // Someone adds a note in between.
    await s.calendar.appendNote(swim.id, "Note from the board (Hall, 24 Nov): towel");
    const applied = await s.api("change-apply", { id: preview.json.preview.token }, cookie);
    expect(applied.status).toBe(409);
    expect(applied.json.outcome).toBe("stale");
    expect(s.calendar.events[0]).toMatchObject({ startTime: "14:00" });
    // A preview is used once.
    expect((await s.api("change-apply", { id: preview.json.preview.token }, cookie)).json.outcome).toBe("too-late");
  });

  it("forgets a preview after 10 minutes", async () => {
    const s = setup(() => halfHourLater);
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const preview = await s.api("change-preview", { kind: "event", id: swim.id, text: "later" }, cookie);
    s.later(10 * 60_000 + 1000);
    expect((await s.api("change-apply", { id: preview.json.preview.token }, cookie)).json.outcome).toBe("too-late");
  });

  it("keeps a Proposed item Proposed, and a confirmed one confirmed", async () => {
    const s = setup(() => ans({ date: "2026-11-28" }));
    const cookie = await s.pair();
    const fair = await s.calendar.add(event({ title: "Christmas fair", date: "2026-11-27" }), { proposed: true });
    const party = await s.calendar.add(event({ title: "Party", date: "2026-11-27" }), { proposed: false });
    await previewAndApply(s, cookie, "event", fair.id, "Saturday");
    await previewAndApply(s, cookie, "event", party.id, "Saturday");
    expect(s.calendar.events.map((e) => [e.title, e.date, e.proposed])).toEqual([
      ["Christmas fair", "2026-11-28", true],
      ["Party", "2026-11-28", false],
    ]);
  });

  it("moves an event's prep tasks and linked events with it, and says so in the preview", async () => {
    const s = setup(() => ans({ date: "2026-12-04" }));
    const cookie = await s.pair();
    const trip = await s.calendar.add(event({ title: "Zoo trip", date: "2026-11-27" }), { proposed: false });
    const packed = await s.tasks.add(task({ title: "Packed lunch", dueDate: "2026-11-26" }), { proposed: false, forEventId: trip.id });
    const pickup = await s.calendar.add(event({ title: "Pick up from zoo trip", date: "2026-11-27", startTime: "16:00" }), { proposed: false, forEventId: trip.id });

    const preview = await s.api("change-preview", { kind: "event", id: trip.id, text: "a week later" }, cookie);
    expect(preview.json.preview.lines).toEqual([{ label: "Date", from: "Fri 27 Nov", to: "Fri 4 Dec" }]);
    expect(preview.json.preview.also).toBe("Also moves 1 prep task and 1 linked event.");
    const applied = await s.api("change-apply", { id: preview.json.preview.token }, cookie);
    expect(s.tasks.tasks.find((t) => t.id === packed.id)).toMatchObject({ dueDate: "2026-12-03", proposed: false });
    expect(s.calendar.events.find((e) => e.id === pickup.id)).toMatchObject({ date: "2026-12-04", proposed: false });

    // Undo moves them back too.
    expect((await s.api("change-undo", { id: applied.json.undo.id }, cookie)).json.outcome).toBe("done");
    expect(s.tasks.tasks.find((t) => t.id === packed.id)!.dueDate).toBe("2026-11-26");
    expect(s.calendar.events.find((e) => e.id === pickup.id)!.date).toBe("2026-11-27");
  });
});

// ---------------------------------------------------------------- undo

describe("Undo", () => {
  it("puts every field back within 10 minutes", async () => {
    const long = "Bring goggles and a towel. ".repeat(20).trim();
    const s = setup(() =>
      ans({ title: "Swimming gala", date: "2026-11-28", startTime: "09:00", endTime: "12:00", location: "Leisure centre", details: "Wear club kit" }),
    );
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson({ ...swimming(), details: long });
    const before = structuredClone(s.calendar.events[0]!);
    const applied = await previewAndApply(s, cookie, "event", swim.id, "it's the gala on Saturday morning at the leisure centre, wear club kit");
    expect(s.calendar.events[0]).toMatchObject({ title: "Swimming gala", date: "2026-11-28", startTime: "09:00", location: "Leisure centre" });

    s.later(9 * 60_000);
    const undone = await s.api("change-undo", { id: applied.json.undo.id }, cookie);
    expect(undone.json.outcome).toBe("done");
    const after = s.calendar.events[0]!;
    for (const f of ["title", "date", "startTime", "endTime", "location", "createdByService", "proposed"] as const) expect(after[f]).toBe(before[f]);
    // The whole of the details, not a shortened copy.
    expect(parse(after.details).details).toBe(long);
    // The description is back exactly as it was: no history line from the change or the Undo.
    expect(after.details).toBe(before.details);
    expect(parse(after.details).history).toEqual([]);
    // The Undo has its own activity record, so the Inbox shows it.
    expect(s.activityStore.value.map((r) => r.action)).toEqual(["changed", "changed"]);
    expect(s.activityStore.value[1]).toMatchObject({ reason: "Undone on the board", source: { type: "board" } });
  });

  it("puts a task's notes back exactly too", async () => {
    const s = setup(() => ans({ title: "Book the boiler service (Gas Co)", dueDate: "2026-11-30" }));
    const cookie = await s.pair();
    const boiler = s.tasks.addByPerson(task({ title: "Book the boiler service", project: "Home", dueDate: null, notes: "Number on the fridge\nFrom email 2026-11-20" }));
    const applied = await previewAndApply(s, cookie, "task", boiler.id);
    expect(s.tasks.tasks[0]!.notes).toContain("Changed on the board (Kitchen)");
    await s.api("change-undo", { id: applied.json.undo.id }, cookie);
    expect(s.tasks.tasks[0]!.notes).toBe("Number on the fridge\nFrom email 2026-11-20");
  });

  it("clears a due date the change added", async () => {
    const s = setup(() => ans({ dueDate: "2026-11-30" }));
    const cookie = await s.pair();
    const boiler = s.tasks.addByPerson(task({ title: "Boiler", project: "Home", dueDate: null }));
    const applied = await previewAndApply(s, cookie, "task", boiler.id, "by Monday");
    await s.api("change-undo", { id: applied.json.undo.id }, cookie);
    expect(s.tasks.tasks[0]!.dueDate).toBeNull();
  });

  it("is gone after 10 minutes", async () => {
    const s = setup(() => halfHourLater);
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const applied = await previewAndApply(s, cookie, "event", swim.id);
    s.later(10 * 60_000 + 1000);
    expect((await s.api("change-undo", { id: applied.json.undo.id }, cookie)).json.outcome).toBe("too-late");
    expect(s.calendar.events[0]!.startTime).toBe("14:30");
  });

  it("refuses if the item changed again since", async () => {
    const s = setup(() => halfHourLater);
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const applied = await previewAndApply(s, cookie, "event", swim.id);
    await s.calendar.appendNote(swim.id, "Note from the board (Hall, 24 Nov): towel");
    expect((await s.api("change-undo", { id: applied.json.undo.id }, cookie)).json.outcome).toBe("stale");
  });
});

// ---------------------------------------------------------------- the Inbox, logs and limits

describe("the Inbox, logs and limits", () => {
  it("shows a change made on the board in the Inbox as Changed", async () => {
    const s = setup(() => halfHourLater);
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    await previewAndApply(s, cookie, "event", swim.id);
    s.later(31_000);
    const html = await (await s.get("/board", cookie)).text();
    const inbox = /<section class="panel inbox"[\s\S]*?<\/section>/.exec(html)![0];
    expect(inbox).toContain('<span class="ilabel ilabel-blue">Changed</span>');
    expect(inbox).toContain("Time 14:00 → 14:30");
    expect(inbox).toContain("Kitchen · today 10:00");
    const data = await (await s.get("/board/data", cookie)).json();
    expect(buildInbox(data, s.activityStore.value, s.clock.now).entries.map((e) => e.type)).toEqual(["changed"]);
  });

  it("never logs the typed text, titles or values", async () => {
    const s = setup(() => ans({ startTime: "14:30", endTime: "15:30", location: "Leisure centre", title: "Secret swimming" }));
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const applied = await previewAndApply(s, cookie, "event", swim.id, "zebra crossing words");
    await s.api("change-undo", { id: applied.json.undo.id }, cookie);
    const logged = JSON.stringify(s.log.lines);
    for (const secret of ["zebra", "Swimming", "Secret", "Leisure", "14:30", "goggles"]) expect(logged).not.toContain(secret);
    expect(s.log.lines.filter((l) => l.message === "board.action").map((l) => l.fields?.action)).toEqual(["change-preview", "change-apply", "change-undo"]);
  });

  it(`allows ${CHANGE_PREVIEWS_PER_HOUR} previews an hour from one screen, then says to wait`, async () => {
    const s = setup(() => halfHourLater);
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    for (let i = 0; i < CHANGE_PREVIEWS_PER_HOUR; i++) {
      expect((await s.api("change-preview", { kind: "event", id: swim.id, text: "later" }, cookie)).json.outcome).toBe("done");
    }
    const over = await s.api("change-preview", { kind: "event", id: swim.id, text: "later" }, cookie);
    expect(over.status).toBe(429);
    expect(over.json.outcome).toBe("too-many");
    expect(s.proposer.calls).toHaveLength(CHANGE_PREVIEWS_PER_HOUR);
    const warning = s.log.lines.find((l) => l.message === "board.change_rate_limited")!;
    expect(warning).toMatchObject({ severity: "WARNING", fields: { count: CHANGE_PREVIEWS_PER_HOUR + 1 } });
    s.later(60 * 60_000);
    expect((await s.api("change-preview", { kind: "event", id: swim.id, text: "later" }, cookie)).json.outcome).toBe("done");
  });
});

// ---------------------------------------------------------------- without JavaScript

describe("without JavaScript", () => {
  it("offers Change on rows (not Shopping), then a page to type it, a preview, Apply and Undo", async () => {
    const s = setup(() => halfHourLater);
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    await s.tasks.add(task({ title: "Milk", project: "Shopping" }), { proposed: false });

    const calendar = await (await s.get("/board/calendar", cookie)).text();
    // Behind the row's title (#151): its actions page links to the change page.
    const tray = `/board/item?kind=event&id=${swim.id}&back=%2Fcalendar&do=note,change,convert`;
    expect(calendar).toContain(`href="${tray.replace(/&/g, "&amp;")}"`);
    expect(await (await s.get(tray, cookie)).text()).toContain(`href="/board/change?kind=event&amp;id=${swim.id}&amp;back=%2Fcalendar"`);
    expect(await (await s.get("/board/shopping", cookie)).text()).not.toContain("/board/change");

    const page = await (await s.get(`/board/change?kind=event&id=${swim.id}&back=/calendar`, cookie)).text();
    expect(page).toContain('<form method="post" action="/board/actions/change-preview">');
    expect(page).toContain('placeholder="e.g. starts half an hour later, now at the leisure centre, move to Friday"');
    expect(page).toContain('maxlength="300"');
    expect(withoutTapFeedback(page)).not.toContain("<script");

    const preview = await (await s.form("/board/actions/change-preview", { kind: "event", id: swim.id, back: "/calendar", text: "half an hour later" }, cookie)).text();
    expect(preview).toContain("Check the change");
    expect(preview).toMatch(/<th>Time<\/th><td>14:00<\/td><td>→<\/td><td><strong>14:30<\/strong><\/td>/);
    const token = /action="\/board\/actions\/change-apply"[\s\S]*?name="id" value="([^"]+)"/.exec(preview)![1]!;
    expect(s.calendar.events[0]!.startTime).toBe("14:00");

    const applied = await s.form("/board/actions/change-apply", { id: token, back: "/calendar" }, cookie);
    const location = applied.headers.get("location")!;
    expect(location).toMatch(/^\/board\/calendar\?msg=changed&changeundo=[A-Za-z0-9_-]+$/);
    expect(s.calendar.events[0]!.startTime).toBe("14:30");

    const board = await (await s.get(location, cookie)).text();
    expect(board).toContain("Changed.");
    const undoForm = /<form method="post" action="\/board\/actions\/change-undo"[\s\S]*?<\/form>/.exec(board)![0];
    const undoToken = /name="id" value="([^"]+)"/.exec(undoForm)![1]!;
    const undone = await s.form("/board/actions/change-undo", { id: undoToken, back: "/calendar" }, cookie);
    expect(undone.headers.get("location")).toBe("/board/calendar?msg=done");
    expect(s.calendar.events[0]!.startTime).toBe("14:00");
  });

  it("shows why, keeping the text, when nothing can change", async () => {
    const s = setup(() => ans({ understood: false, reason: "I can only change this item's title, date, time, place or details." }));
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const html = await (await s.form("/board/actions/change-preview", { kind: "event", id: swim.id, back: "", text: "delete this" }, cookie)).text();
    expect(html).toContain("I can only change this item&#39;s title, date, time, place or details.");
    expect(html).toContain(">delete this</textarea>");
  });

  it("needs the CSRF token", async () => {
    const s = setup(() => halfHourLater);
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const res = await s.app.request("/board/actions/change-preview", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
      body: new URLSearchParams({ kind: "event", id: swim.id, text: "later" }).toString(),
    });
    expect(res.status).toBe(403);
    expect(s.proposer.calls).toHaveLength(0);
  });
});
