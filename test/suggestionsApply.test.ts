import { describe, expect, it } from "vitest";
import { ActivityLog, eventEntry, fromTo, type ActivityChange, type ActivityRecord } from "../src/activity/log.js";
import { createApp } from "../src/app.js";
import { RateLimiter } from "../src/auth/rateLimit.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth, csrfTokenFor } from "../src/board/auth.js";
import { BoardChanges, CHANGE_PREVIEWS_PER_HOUR } from "../src/board/change.js";
import { BoardDataService } from "../src/board/data.js";
import { MESSAGES } from "../src/board/shared.js";
import { boardExtras, BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { suggestionEntries } from "../src/changes/suggest.js";
import type { ItemSuggestion } from "../src/domain/types.js";
import type { BoardChangeProposer, StoredEvent } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { event, FakeCalendarStore, FakeTaskStore, task } from "./fakes.js";

/**
 * Apply change and Ignore on a suggested change in the Inbox (#82).
 * Made-up people and events throughout.
 */

const TZ = "Europe/London";
// Tuesday 24 November 2026, 10:00 in London.
const NOW = new Date("2026-11-24T10:00:00Z");
const KEY = base32Decode(newSecret())!;

/** Claude is never asked anything here: applying a suggestion makes no Claude call. */
const noClaude: BoardChangeProposer = {
  propose: async () => {
    throw new Error("Claude should not be called to apply a suggestion");
  },
};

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

function setup() {
  const clock = { now: NOW };
  const now = () => clock.now;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const stateObject = new MemoryObject(emptyBoardState());
  const state = new BoardStateService(stateObject as VersionedStore<BoardState>, now);
  let n = 0;
  const activityStore = new MemoryObject<ActivityRecord[]>([]);
  const activity = new ActivityLog({ store: activityStore, log, now, newId: () => `a${++n}` });
  const data = new BoardDataService({ tasks, calendar, timeZone: TZ, log, now, extras: () => boardExtras(state) });
  const changes = new BoardChanges({
    tasks, calendar, state, proposer: noClaude, log, timeZone: TZ, now, activity, reader: activity,
    limiter: new RateLimiter(CHANGE_PREVIEWS_PER_HOUR, 60 * 60_000, () => clock.now.getTime()),
    onChange: () => data.clear(),
  });
  const actions = new BoardActions({ tasks, calendar, state, log, now, onChange: () => data.clear(), timeZone: TZ, activity, reader: activity });
  const app = createApp({
    board: { auth: new BoardAuth({ state, totpKey: KEY, log, now }), data, actions, log, now, timeZone: TZ, activity, changes },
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
  const api = async (action: string, body: unknown, cookie: string, csrf = csrfTokenFor(cookie)) => {
    const res = await app.request(`/board/api/actions/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Cookie: `fb_session=${cookie}`, "X-CSRF-Token": csrf },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  const form = (path: string, fields: Record<string, string>, cookie: string) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
      body: new URLSearchParams({ _csrf: csrfTokenFor(cookie), ...fields }).toString(),
    });
  const home = async (cookie: string) => (await app.request("/board", { headers: { Cookie: `fb_session=${cookie}` } })).text();

  /** A `suggested` record, as the email job writes one (changes/suggest.ts). */
  async function suggest(e: StoredEvent, change: Record<string, [string | null, string]>, reason = "The letter says so.") {
    const c: ActivityChange = {};
    for (const [field, [from, to]] of Object.entries(change)) c[field as keyof ActivityChange] = fromTo(field as "title", from, to);
    await activity.record([{ ...eventEntry("suggested", e, { type: "email", label: "Email: Pool letter" }), change: c, reason }]);
    const records = await activity.list();
    return records[0]!.id;
  }
  const later = (ms: number) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  return { app, tasks, calendar, state, stateObject, activity, activityStore, log, pair, api, form, home, suggest, later };
}

/** A person's swimming lesson, 14:00 to 15:00 on Friday. */
const swimming = () =>
  event({ title: "Junior Otters swimming", date: "2026-11-27", startTime: "14:00", endTime: "15:00", location: "Leisure centre", details: "Bring goggles" });

const fieldsOf = ({ title, date, startTime, endTime, location, details }: StoredEvent) => ({ title, date, startTime, endTime, location, details });

describe("Apply change", () => {
  it("changes only the suggested fields, writes a board `changed` record, clears the row, and Undo puts them back", async () => {
    const s = setup();
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const id = await s.suggest(swim, { startTime: ["14:00", "14:30"], endTime: ["15:00", "15:30"] });
    expect(await s.home(cookie)).toContain("Apply change");

    const { status, json } = await s.api("suggestion-apply", { records: id }, cookie);
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, outcome: "done", undo: { action: "change-undo", kind: "event" } });
    const after = s.calendar.events.find((e) => e.id === swim.id)!;
    expect(fieldsOf(after)).toMatchObject({ ...fieldsOf(swim), startTime: "14:30", endTime: "15:30", details: expect.stringContaining("Bring goggles") });
    expect(after.createdByService).toBe(false);

    const changed = (await s.activity.list()).find((r) => r.action === "changed")!;
    expect(changed).toMatchObject({
      source: { type: "board", label: "Kitchen" },
      item: { kind: "event", id: swim.id },
      change: { startTime: { from: "14:00", to: "14:30" }, endTime: { from: "15:00", to: "15:30" } },
    });
    expect(Object.keys(changed.change!)).toEqual(["startTime", "endTime"]);
    expect(s.stateObject.value.suggestionsDone).toEqual({ [id]: NOW.toISOString() });
    expect(await s.home(cookie)).not.toContain("Apply change");

    // Undo: the change's own Undo puts the event back; the suggestion stays done.
    expect((await s.api("change-undo", { kind: "event", id: json.undo.id }, cookie)).json.outcome).toBe("done");
    expect(fieldsOf(s.calendar.events.find((e) => e.id === swim.id)!)).toMatchObject({ startTime: "14:00", endTime: "15:00", details: "Bring goggles" });
    expect(await s.home(cookie)).not.toContain("Apply change");

    // Logs: action, kind and outcome only.
    const line = s.log.lines.find((l) => l.message === "board.action" && l.fields?.action === "suggestion-apply")!;
    expect(line.fields).toEqual({ action: "suggestion-apply", kind: "event", outcome: "done" });
    expect(JSON.stringify(s.log.lines)).not.toContain("swimming");
  });

  it("compares details against the details paragraph only, so a board note isn't in the suggestion and is there once after Apply (#93)", async () => {
    const s = setup();
    const cookie = await s.pair();
    const note = "Note from the board (Kitchen, 23 Nov): Towel is in the blue bag";
    const swim = s.calendar.addByPerson({ ...swimming(), details: `Bring goggles\n\n${note}` });
    const [entry] = await suggestionEntries({
      suggestions: [{
        ref: "E1", reason: "Pool letter.",
        changes: { title: null, date: null, startTime: null, endTime: null, location: null, details: "Bring goggles and a swim cap" },
      }],
      personRefs: new Map([["E1", { kind: "event" as const, id: swim.id, title: swim.title }]]), calendar: s.calendar,
      source: { type: "email" as const, label: "Email: Pool letter" }, trusted: true, reader: s.activity, log: s.log, logAs: "email",
    });
    expect(entry!.change).toEqual({ details: { from: "Bring goggles", to: "Bring goggles and a swim cap" } });
    expect(JSON.stringify(entry)).not.toContain("Towel");
    await s.activity.record([entry!]);
    const id = (await s.activity.list())[0]!.id;

    const { json } = await s.api("suggestion-apply", { records: id }, cookie);
    expect(json.outcome).toBe("done");
    const details = s.calendar.events.find((e) => e.id === swim.id)!.details;
    expect(details.startsWith("Bring goggles and a swim cap\n\n")).toBe(true);
    expect(details.split(note)).toHaveLength(2);
  });

  it("refuses a stale suggestion and writes nothing", async () => {
    const s = setup();
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const id = await s.suggest(swim, { startTime: ["14:00", "14:30"], location: ["Leisure centre", "Village pool"] });
    // Someone moved it in Google Calendar since.
    s.calendar.events.find((e) => e.id === swim.id)!.startTime = "14:15";
    const events = structuredClone(s.calendar.events);
    const log = structuredClone(s.activityStore.value);

    const { status, json } = await s.api("suggestion-apply", { records: id }, cookie);
    expect(status).toBe(409);
    expect(json).toMatchObject({ ok: false, outcome: "stale", reason: MESSAGES["suggestion-stale"] });
    expect(s.calendar.events).toEqual(events);
    expect(s.activityStore.value).toEqual(log);
    expect(s.stateObject.value.suggestionsDone).toEqual({});
    expect(s.stateObject.value.recentChanges).toEqual({});
    // The row stays, so it can still be ignored.
    expect(await s.home(cookie)).toContain("Apply change");
  });

  it("refuses a suggestion whose details were cut in the log, and applies none of its fields", async () => {
    const s = setup();
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const long = "Lessons move to the small pool while the main pool is repainted. ".repeat(5).trim();
    const id = await s.suggest(swim, { startTime: ["14:00", "14:30"], details: ["Bring goggles", long] });
    const events = structuredClone(s.calendar.events);

    const { status, json } = await s.api("suggestion-apply", { records: id }, cookie);
    expect(status).toBe(403);
    expect(json).toMatchObject({ ok: false, outcome: "not-allowed", reason: "Too long to apply here. Change it in Google Calendar." });
    expect(s.calendar.events).toEqual(events);
    expect((await s.activity.list()).map((r) => r.action)).toEqual(["suggested"]);
  });

  it("moves linked events and prep tasks when it moves the date", async () => {
    const s = setup();
    const cookie = await s.pair();
    const trip = s.calendar.addByPerson(event({ title: "Zoo trip", date: "2026-11-27" }));
    const packed = await s.tasks.add(task({ title: "Packed lunch", dueDate: "2026-11-26" }), { proposed: false, forEventId: trip.id });
    const pickup = await s.calendar.add(event({ title: "Pick up from zoo", date: "2026-11-27", startTime: "16:00" }), { proposed: false, forEventId: trip.id });
    const id = await s.suggest(trip, { date: ["2026-11-27", "2026-12-04"] });

    expect((await s.api("suggestion-apply", { records: id }, cookie)).json.outcome).toBe("done");
    expect(s.calendar.events.find((e) => e.id === trip.id)!.date).toBe("2026-12-04");
    expect(s.tasks.tasks.find((t) => t.id === packed.id)!.dueDate).toBe("2026-12-03");
    expect(s.calendar.events.find((e) => e.id === pickup.id)!.date).toBe("2026-12-04");
  });

  it("applies two suggestions on one event together, as the row shows them", async () => {
    const s = setup();
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const first = await s.suggest(swim, { startTime: ["14:00", "14:30"] });
    s.later(60_000);
    const second = await s.suggest(swim, { location: ["Leisure centre", "Village pool"] });
    const page = await s.home(cookie);
    expect(page.match(/Apply change<\/button>/g)).toHaveLength(1);
    expect(page).toContain(`name="records" value="${first},${second}"`);

    const { json } = await s.api("suggestion-apply", { records: `${first},${second}` }, cookie);
    expect(json.outcome).toBe("done");
    expect(s.calendar.events.find((e) => e.id === swim.id)).toMatchObject({ startTime: "14:30", location: "Village pool", endTime: "15:00" });
    expect(Object.keys(s.stateObject.value.suggestionsDone).sort()).toEqual([first, second].sort());
    expect((await s.activity.list()).filter((r) => r.action === "changed")).toHaveLength(1);
  });

  it("works without JavaScript: the form redirects with the change's Undo, and a refusal says why", async () => {
    const s = setup();
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const id = await s.suggest(swim, { startTime: ["14:00", "14:30"] });
    const res = await s.form("/board/actions/suggestion-apply", { records: id, back: "", y: "120" }, cookie);
    expect(res.status).toBe(303);
    const location = res.headers.get("location")!;
    expect(location).toMatch(/^\/board\?msg=changed&changeundo=[A-Za-z0-9_-]+&y=120$/);
    const page = await (await s.app.request(location, { headers: { Cookie: `fb_session=${cookie}` } })).text();
    expect(page).toContain("Changed.");
    expect(page).toContain(`action="/board/actions/change-undo"`);

    const party = s.calendar.addByPerson(event({ title: "Party", date: "2026-11-28", startTime: "15:00" }));
    const stale = await s.suggest(party, { startTime: ["15:00", "16:00"] });
    s.calendar.events.find((e) => e.id === party.id)!.startTime = "15:30";
    const refused = await s.form("/board/actions/suggestion-apply", { records: stale, back: "" }, cookie);
    expect(refused.headers.get("location")).toBe("/board?msg=suggestion-stale");
    const shown = await (await s.app.request("/board?msg=suggestion-stale", { headers: { Cookie: `fb_session=${cookie}` } })).text();
    expect(shown).toContain(MESSAGES["suggestion-stale"]);
  });
});

describe("Ignore", () => {
  it("clears the row and writes nothing to the event or the log; the same suggestion stays ignored, a different one shows", async () => {
    const s = setup();
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const id = await s.suggest(swim, { startTime: ["14:00", "14:30"] });
    const events = structuredClone(s.calendar.events);
    const log = structuredClone(s.activityStore.value);

    const res = await s.form("/board/actions/suggestion-ignore", { records: id, back: "" }, cookie);
    expect(res.headers.get("location")).toBe("/board?msg=ignored");
    expect(s.calendar.events).toEqual(events);
    expect(s.activityStore.value).toEqual(log);
    expect(s.stateObject.value.suggestionsDone).toEqual({ [id]: NOW.toISOString() });
    expect(await s.home(cookie)).not.toContain("Apply change");
    const line = s.log.lines.find((l) => l.message === "board.action" && l.fields?.action === "suggestion-ignore")!;
    expect(line.fields).toEqual({ action: "suggestion-ignore", kind: "event", outcome: "done" });

    // The same suggestion from another email: #81's dedupe makes no new record, so it stays ignored.
    const again = (changes: Partial<ItemSuggestion["changes"]>): ItemSuggestion => ({
      ref: "E1", reason: "Another letter.",
      changes: { title: null, date: null, startTime: null, endTime: null, location: null, details: null, ...changes },
    });
    const ctx = {
      personRefs: new Map([["E1", { kind: "event" as const, id: swim.id, title: swim.title }]]), calendar: s.calendar,
      source: { type: "email" as const, label: "Email: Another letter" }, trusted: true, reader: s.activity, log: s.log, logAs: "email",
    };
    expect(await suggestionEntries({ ...ctx, suggestions: [again({ startTime: "14:30" })] })).toEqual([]);

    // A different suggestion for the same event still shows.
    const different = await suggestionEntries({ ...ctx, suggestions: [again({ location: "Village pool" })] });
    expect(different).toHaveLength(1);
    await s.activity.record(different);
    s.later(1000);
    const page = await s.home(cookie);
    expect(page).toContain("Apply change");
    expect(page).toContain("Village pool");
    expect(page).not.toContain("14:00 → 14:30");
  });

  it("works from the island too, and refuses a second time with nothing to do", async () => {
    const s = setup();
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const id = await s.suggest(swim, { startTime: ["14:00", "14:30"] });
    expect((await s.api("suggestion-ignore", { records: id }, cookie)).json).toMatchObject({ ok: true, outcome: "done" });
    expect((await s.api("suggestion-ignore", { records: id }, cookie)).json.outcome).toBe("nothing-to-do");
    expect((await s.api("suggestion-apply", { records: id }, cookie)).json.outcome).toBe("nothing-to-do");
    expect(s.calendar.events.find((e) => e.id === swim.id)!.startTime).toBe("14:00");
  });
});

describe("what Apply and Ignore accept", () => {
  it("needs a signed-in screen and the CSRF token", async () => {
    const s = setup();
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const id = await s.suggest(swim, { startTime: ["14:00", "14:30"] });
    for (const action of ["suggestion-apply", "suggestion-ignore"]) {
      const signedOut = await s.app.request(`/board/api/actions/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": "x" },
        body: JSON.stringify({ records: id }),
      });
      expect(signedOut.status).toBe(401);
      expect((await s.api(action, { records: id }, cookie, "wrong")).status).toBe(403);
      const noToken = await s.app.request(`/board/actions/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
        body: new URLSearchParams({ records: id }).toString(),
      });
      expect(noToken.status).toBe(403);
      expect((await s.api(action, { records: id, extra: 1 }, cookie)).status).toBe(400);
    }
    expect(s.calendar.events.find((e) => e.id === swim.id)!.startTime).toBe("14:00");
    expect(s.stateObject.value.suggestionsDone).toEqual({});
  });

  it("refuses record IDs that aren't one event's suggestions", async () => {
    const s = setup();
    const cookie = await s.pair();
    const swim = s.calendar.addByPerson(swimming());
    const party = s.calendar.addByPerson(event({ title: "Party", date: "2026-11-28", startTime: "15:00" }));
    const a = await s.suggest(swim, { startTime: ["14:00", "14:30"] });
    const b = await s.suggest(party, { startTime: ["15:00", "16:00"] });
    await s.activity.record([eventEntry("added", swim, { type: "email", label: "Email: Pool letter" })]);
    const added = (await s.activity.list())[0]!.id;

    for (const action of ["suggestion-apply", "suggestion-ignore"]) {
      expect((await s.api(action, { records: added }, cookie)).json.outcome).toBe("not-allowed");
      expect((await s.api(action, { records: `${a},${added}` }, cookie)).json.outcome).toBe("not-allowed");
      expect((await s.api(action, { records: `${a},${b}` }, cookie)).json.outcome).toBe("not-allowed");
      expect((await s.api(action, { records: "nope" }, cookie)).json.outcome).toBe("not-found");
      expect((await s.api(action, { records: "" }, cookie)).json.outcome).toBe("not-allowed");
      expect((await s.api(action, { records: "<bad>" }, cookie)).json.outcome).toBe("not-allowed");
    }
    expect(s.calendar.events.map((e) => e.startTime)).toEqual(["14:00", "15:00"]);
    expect(s.stateObject.value.suggestionsDone).toEqual({});
  });
});
