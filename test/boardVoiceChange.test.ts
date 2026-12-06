import { describe, expect, it } from "vitest";
import { ActivityLog, type ActivityRecord } from "../src/activity/log.js";
import { createApp } from "../src/app.js";
import { RateLimiter } from "../src/auth/rateLimit.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth, csrfTokenFor } from "../src/board/auth.js";
import { BoardChanges, CHANGE_PREVIEWS_PER_HOUR, HEARD_MESSAGES } from "../src/board/change.js";
import { BoardDataService } from "../src/board/data.js";
import { boardExtras, BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { CaptureService, heardChange } from "../src/capture/service.js";
import { boardCandidates, CANDIDATE_DAYS_AHEAD, withRefs, type Candidate } from "../src/changes/refs.js";
import type { CaptureExtraction, HeardChange } from "../src/domain/types.js";
import type { BoardChangeProposer, ExtractionRequest, Extractor } from "../src/integrations/types.js";
import { memoryLogger } from "../src/log.js";
import { event, extraction, FakeCalendarStore, FakeTaskStore, task } from "./fakes.js";

/**
 * A change said or typed in Home's box (#80): capture lists the board's
 * items by ref, Claude names the item and the fields, the code checks it,
 * and the board shows the Change button's preview. Nothing is written until
 * Apply; Undo works for 10 minutes. Made-up data throughout.
 */

const TZ = "Europe/London";
// Wednesday 25 November 2026, 10:00 in London.
const NOW = new Date("2026-11-25T10:00:00Z");
const KEY = base32Decode(newSecret())!;

/** Claude's change: only the fields given; the rest leave as they are. */
function change(o: Partial<HeardChange> = {}): HeardChange {
  return { refs: [], title: null, date: null, startTime: null, endTime: null, location: null, details: null, reason: "Changed.", ...o };
}

/** Fake Claude for capture: answers from what it was shown, and keeps each request. */
class ScriptedExtractor implements Extractor {
  requests: ExtractionRequest[] = [];
  constructor(public answer: (r: ExtractionRequest) => CaptureExtraction = () => extraction()) {}
  async extract(r: ExtractionRequest) {
    this.requests.push(r);
    return this.answer(r);
  }
}

/** The ref Claude was shown for an item with this title (the first, if several). */
const refOf = (r: ExtractionRequest, title: string) => r.candidates!.find((c) => c.title === title)!.ref;
const refsOf = (r: ExtractionRequest, title: string) => r.candidates!.filter((c) => c.title === title).map((c) => c.ref);

const noProposer: BoardChangeProposer = {
  propose: async () => {
    throw new Error("The Change button's Claude call isn't used for a heard change");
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

function setup(answer?: ScriptedExtractor["answer"]) {
  const clock = { now: NOW };
  const now = () => clock.now;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const stateStore = new MemoryObject(emptyBoardState()) as MemoryObject<BoardState>;
  const state = new BoardStateService(stateStore, now);
  let n = 0;
  const activity = new ActivityLog({ store: new MemoryObject<ActivityRecord[]>([]), log, now, newId: () => `a${++n}` });
  const extractor = new ScriptedExtractor(answer);
  const data = new BoardDataService({ tasks, calendar, timeZone: TZ, log, now, extras: () => boardExtras(state) });
  const changes = new BoardChanges({
    tasks, calendar, state, proposer: noProposer, log, timeZone: TZ, now, activity,
    limiter: new RateLimiter(CHANGE_PREVIEWS_PER_HOUR, 60 * 60_000, () => clock.now.getTime()),
    onChange: () => data.clear(),
  });
  const capture = new CaptureService({ extractor, tasks, calendar, timeZone: TZ, now, log, activity, budgetMs: 10_000 });
  const app = createApp({
    board: {
      auth: new BoardAuth({ state, totpKey: KEY, log, now }),
      data,
      actions: new BoardActions({ tasks, calendar, state, log, now, onChange: () => data.clear(), timeZone: TZ }),
      log, now, timeZone: TZ, activity, changes,
      capture: (input) => capture.capture(input),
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
  const say = (text: string, cookie: string, place?: "home" | "shopping") => api("voice-add", place ? { text, place } : { text }, cookie);
  const form = (path: string, fields: Record<string, string>, cookie: string) =>
    app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: `fb_session=${cookie}` },
      body: new URLSearchParams({ _csrf: csrfTokenFor(cookie), ...fields }).toString(),
    });
  const pending = () => Object.keys(stateStore.value.pendingChanges).length;
  return { app, tasks, calendar, state, activity, extractor, log, clock, pair, api, say, form, pending };
}

/** A person's hockey match on Saturday 28 Nov, 10:00 to 11:30, at home. */
const hockey = (o: Partial<ReturnType<typeof event>> = {}) =>
  event({ title: "Hockey match", date: "2026-11-28", startTime: "10:00", endTime: "11:30", location: "Home pitch", details: "", ...o });

describe("a change heard in Home's box", () => {
  it("lists the board's items by ref (never their IDs), and previews the one that fits without writing anything", async () => {
    const s = setup((r) => extraction({ changes: [change({ refs: [refOf(r, "Hockey match")], location: "Away" })] }));
    const cookie = await s.pair();
    const match = s.calendar.addByPerson(hockey());
    s.tasks.addByPerson({ title: "Book optician", dueDate: null, project: "Admin", about: null, assignee: null, notes: "" });
    const before = structuredClone(s.calendar.events);

    const { status, json } = await s.say("the hockey on Saturday is now away", cookie);
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.added).toEqual([]);
    expect(json.choices).toHaveLength(1);
    expect(json.choices[0]).toMatchObject({ kind: "event", id: match.id, title: "Hockey match", when: "Sat 28 Nov 10:00" });
    expect(json.choices[0].preview.lines).toEqual([{ label: "Place", from: "Home pitch", to: "Away" }]);
    expect(s.calendar.events).toEqual(before);
    expect(s.calendar.edits).toEqual([]);
    expect(s.tasks.tasks).toHaveLength(1);

    const sent = s.extractor.requests[0]!;
    expect(sent.source).toBe("board");
    expect(sent.candidates).toEqual([
      { ref: "E1", kind: "event", title: "Hockey match", date: "2026-11-28", time: "10:00" },
      { ref: "T1", kind: "task", title: "Book optician", date: null, time: null },
    ]);
    expect(JSON.stringify(sent.candidates)).not.toContain(match.id);
  });

  it("Apply changes the event, records 'Changed on the board', and Undo puts it back", async () => {
    const s = setup((r) => extraction({ changes: [change({ refs: [refOf(r, "Hockey match")], location: "Away" })] }));
    const cookie = await s.pair();
    const match = s.calendar.addByPerson(hockey());
    const { json } = await s.say("the hockey on Saturday is now away", cookie);

    const applied = await s.api("change-apply", { kind: "event", id: json.choices[0].preview.token }, cookie);
    expect(applied.json).toMatchObject({ ok: true, outcome: "done", undo: { action: "change-undo" } });
    expect(s.calendar.events.find((e) => e.id === match.id)!.location).toBe("Away");
    const records = await s.activity.list();
    expect(records.map((r) => [r.action, r.item.id, r.source.label])).toContainEqual(["changed", match.id, expect.stringMatching(/Kitchen/)]);

    const undone = await s.api("change-undo", { id: applied.json.undo.id }, cookie);
    expect(undone.json.outcome).toBe("done");
    expect(s.calendar.events.find((e) => e.id === match.id)!.location).toBe("Home pitch");
  });

  it("several items fit: lists each with its title and day, and Apply changes only the one picked", async () => {
    const s = setup((r) => extraction({ changes: [change({ refs: refsOf(r, "Swimming"), startTime: "15:00", endTime: "16:00" })] }));
    const cookie = await s.pair();
    const sat = s.calendar.addByPerson(event({ title: "Swimming", date: "2026-11-28", startTime: "14:00", endTime: "15:00" }));
    const sun = s.calendar.addByPerson(event({ title: "Swimming", date: "2026-11-29", startTime: "14:00", endTime: "15:00" }));

    const { json } = await s.say("swimming is at 3 now", cookie);
    expect(json.choices.map((c: any) => [c.id, c.title, c.when])).toEqual([
      [sat.id, "Swimming", "Sat 28 Nov 14:00"],
      [sun.id, "Swimming", "Sun 29 Nov 14:00"],
    ]);
    expect(s.pending()).toBe(2);

    await s.api("change-apply", { kind: "event", id: json.choices[1].preview.token }, cookie);
    expect(s.calendar.events.find((e) => e.id === sun.id)!.startTime).toBe("15:00");
    expect(s.calendar.events.find((e) => e.id === sat.id)!.startTime).toBe("14:00");
  });

  it("nothing fits: says so, changes nothing, and keeps the words (not a 'Sort out' task)", async () => {
    const s = setup(() => extraction({ changes: [change({ refs: [], location: "Away" })] }));
    const cookie = await s.pair();
    s.calendar.addByPerson(hockey());
    const { json } = await s.say("the cricket is now away", cookie);
    expect(json).toMatchObject({ ok: false, outcome: "not-understood", reason: HEARD_MESSAGES["not-found"] });
    expect(s.tasks.tasks).toEqual([]);
    expect(s.pending()).toBe(0);
  });

  it("drops a ref that wasn't listed", async () => {
    const s = setup(() => extraction({ changes: [change({ refs: ["E9", "T40"], location: "Away" })] }));
    const cookie = await s.pair();
    s.calendar.addByPerson(hockey());
    const { json } = await s.say("the hockey is now away", cookie);
    expect(json.reason).toBe(HEARD_MESSAGES["not-found"]);
    expect(s.pending()).toBe(0);
    expect(s.log.lines.find((l) => l.message === "capture.done")!.fields).toMatchObject({ change: "not-found", refsDropped: 2 });
  });

  it("drops a change that alters nothing: no field set, or every field as it already is", async () => {
    const empty = setup((r) => extraction({ changes: [change({ refs: [refOf(r, "Hockey match")] })] }));
    let cookie = await empty.pair();
    empty.calendar.addByPerson(hockey());
    expect((await empty.say("the hockey", cookie)).json.reason).toBe(HEARD_MESSAGES.nothing);
    expect(empty.pending()).toBe(0);

    const same = setup((r) => extraction({ changes: [change({ refs: [refOf(r, "Hockey match")], location: "Home pitch" })] }));
    cookie = await same.pair();
    same.calendar.addByPerson(hockey());
    expect((await same.say("the hockey is at the home pitch", cookie)).json.reason).toBe("That wouldn't change anything.");
    expect(same.pending()).toBe(0);
  });

  it("two changes in one go: handles neither, and asks for one at a time", async () => {
    const s = setup((r) =>
      extraction({
        changes: [change({ refs: [refOf(r, "Hockey match")], location: "Away" }), change({ refs: [refOf(r, "Dentist")], startTime: "15:00" })],
      }),
    );
    const cookie = await s.pair();
    s.calendar.addByPerson(hockey());
    s.calendar.addByPerson(event({ title: "Dentist", date: "2026-11-30", startTime: "09:00", endTime: "09:30" }));
    const { json } = await s.say("the hockey is away and move the dentist to 3pm", cookie);
    expect(json).toMatchObject({ ok: false, reason: HEARD_MESSAGES["one-at-a-time"] });
    expect(s.pending()).toBe(0);
  });

  it("refuses deletes and cancels, whether Claude flags it or the words say it", async () => {
    const flagged = setup(() => extraction({ deleteAsked: true }));
    let cookie = await flagged.pair();
    flagged.calendar.addByPerson(hockey());
    expect((await flagged.say("bin the hockey", cookie)).json).toMatchObject({ ok: false, reason: HEARD_MESSAGES.refused });

    for (const words of ["cancel the hockey", "delete the hockey", "remove the hockey", "scrap the hockey on Saturday"]) {
      const s = setup((r) => extraction({ changes: [change({ refs: [refOf(r, "Hockey match")], title: "Hockey match (off)" })] }));
      cookie = await s.pair();
      s.calendar.addByPerson(hockey());
      const { json } = await s.say(words, cookie);
      expect(json.reason, words).toBe(HEARD_MESSAGES.refused);
      expect(s.pending()).toBe(0);
      expect(s.tasks.tasks, "no 'Sort out' task either").toEqual([]);
    }
  });

  it("a mixed request: the add is saved straight away, the change waits for Apply", async () => {
    const s = setup((r) =>
      extraction({
        tasks: [task({ title: "Squash balls", project: "Shopping" })],
        changes: [change({ refs: [refOf(r, "Hockey match")], location: "Away" })],
      }),
    );
    const cookie = await s.pair();
    const match = s.calendar.addByPerson(hockey());
    const { json } = await s.say("add squash balls, and the hockey is now away", cookie);
    expect(json.added).toEqual([{ title: "Squash balls", where: "Shopping", date: null, check: false }]);
    expect(s.tasks.tasks.map((t) => t.title)).toEqual(["Squash balls"]);
    expect(json.choices[0].preview.lines).toEqual([{ label: "Place", from: "Home pitch", to: "Away" }]);
    expect(s.calendar.events.find((e) => e.id === match.id)!.location).toBe("Home pitch");
  });

  it("an add with a change that can't be found: saves the add and says why the change didn't happen", async () => {
    const s = setup(() => extraction({ tasks: [task({ title: "Squash balls", project: "Shopping" })], changes: [change({ refs: [], location: "Away" })] }));
    const cookie = await s.pair();
    const { json } = await s.say("add squash balls, and the cricket is now away", cookie);
    expect(json).toMatchObject({ ok: true, reason: HEARD_MESSAGES["not-found"] });
    expect(json.added).toHaveLength(1);
    expect(json.choices).toBeUndefined();
  });

  it("on Shopping, a change is refused with 'Changes are made from Home'", async () => {
    const s = setup((r) => extraction({ changes: [change({ refs: [refOf(r, "Hockey match")], location: "Away" })] }));
    const cookie = await s.pair();
    s.calendar.addByPerson(hockey());
    const { json } = await s.say("the hockey is now away", cookie, "shopping");
    expect(json).toMatchObject({ ok: false, reason: "Changes are made from Home." });
    expect(s.pending()).toBe(0);
  });

  it("never logs the words, titles or places", async () => {
    const s = setup((r) => extraction({ changes: [change({ refs: [refOf(r, "Hockey match")], location: "Riverside Park" })] }));
    const cookie = await s.pair();
    s.calendar.addByPerson(hockey());
    await s.say("the hockey on Saturday is now at Riverside Park", cookie);
    const logged = JSON.stringify(s.log.lines);
    expect(logged).not.toMatch(/hockey|Riverside|Home pitch|Saturday/i);
    expect(s.log.lines.find((l) => l.message === "board.action")!.fields).toMatchObject({ action: "change-heard", outcome: "done", choices: 1 });
  });
});

describe("without JavaScript", () => {
  it("one item: the Change button's preview page, with Apply", async () => {
    const s = setup((r) => extraction({ changes: [change({ refs: [refOf(r, "Hockey match")], location: "Away" })] }));
    const cookie = await s.pair();
    s.calendar.addByPerson(hockey());
    const res = await s.form("/board/voice-add", { text: "the hockey on Saturday is now away" }, cookie);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Check the change");
    expect(html).toContain("Hockey match");
    expect(html).toContain('action="/board/actions/change-apply"');
    const token = /name="id" value="([^"]+)"/.exec(html)![1]!;
    const applied = await s.form("/board/actions/change-apply", { kind: "event", id: token, back: "" }, cookie);
    expect(applied.status).toBe(303);
    expect(applied.headers.get("location")).toMatch(/msg=changed&changeundo=/);
    expect(s.calendar.events[0]!.location).toBe("Away");
  });

  it("several items: each with its day, its before → after and its own Apply", async () => {
    const s = setup((r) => extraction({ changes: [change({ refs: refsOf(r, "Swimming"), startTime: "15:00", endTime: "16:00" })] }));
    const cookie = await s.pair();
    s.calendar.addByPerson(event({ title: "Swimming", date: "2026-11-28", startTime: "14:00", endTime: "15:00" }));
    s.calendar.addByPerson(event({ title: "Swimming", date: "2026-11-29", startTime: "14:00", endTime: "15:00" }));
    const html = await (await s.form("/board/voice-add", { text: "swimming is at 3 now" }, cookie)).text();
    expect(html).toContain("Which one?");
    expect(html).toContain("Sat 28 Nov 14:00");
    expect(html).toContain("Sun 29 Nov 14:00");
    expect(html.match(/action="\/board\/actions\/change-apply"/g)).toHaveLength(2);
    expect(s.calendar.edits).toEqual([]);
  });

  it("nothing found: back to the box with the words and why", async () => {
    const s = setup(() => extraction({ changes: [change({ refs: [], location: "Away" })] }));
    const cookie = await s.pair();
    const html = await (await s.form("/board/voice-add", { text: "the cricket is now away" }, cookie)).text();
    expect(html).toContain("I couldn&#39;t find that on the board");
    expect(html).toContain("the cricket is now away");
  });
});

describe("heardChange (the code's checks)", () => {
  const byRef = new Map<string, Candidate>([["E1", { ref: "E1", kind: "event", id: "x", title: "t", date: "2026-11-28", time: null }]]);
  const ex = (o: Partial<CaptureExtraction>) => extraction(o) as CaptureExtraction;

  it("is undefined when no change was asked for", () => {
    expect(heardChange("add milk", ex({ tasks: [task()] }), byRef)).toBeUndefined();
    expect(heardChange("add milk", null, byRef)).toBeUndefined();
  });

  it("keeps a delete word in an add's own title (no change, something to add)", () => {
    expect(heardChange("add cancel the newspaper to Admin", ex({ tasks: [task({ title: "Cancel the newspaper" })] }), byRef)).toBeUndefined();
  });

  it("refuses delete words alone, even if Claude found nothing to add", () => {
    expect(heardChange("cancel the hockey", ex({}), byRef)!.outcome).toEqual({ kind: "refused" });
  });

  it("dedupes refs, and drops unknown ones", () => {
    const r = heardChange("x", ex({ changes: [change({ refs: ["E1", "E1", "E7"], location: "Away" })] }), byRef)!;
    expect(r.outcome).toMatchObject({ kind: "change", targets: [{ id: "x" }] });
    expect(r.counts).toEqual({ changesHeard: 1, changesDropped: 0, refsDropped: 1 });
  });
});

describe("the candidate list", () => {
  it("covers events from today for about six weeks, and open non-Shopping tasks in that window or undated", async () => {
    const tasks = new FakeTaskStore();
    const calendar = new FakeCalendarStore();
    calendar.addByPerson(event({ title: "Soon", date: "2026-11-26" }));
    calendar.addByPerson(event({ title: "Too far", date: "2027-02-01" }));
    tasks.addByPerson({ title: "Milk", dueDate: null, project: "Shopping", about: null, assignee: null, notes: "" });
    tasks.addByPerson({ title: "Undated", dueDate: null, project: "Home", about: null, assignee: null, notes: "" });
    tasks.addByPerson({ title: "Due later", dueDate: "2027-03-01", project: "Home", about: null, assignee: null, notes: "" });
    tasks.addByPerson({ title: "Due soon", dueDate: "2026-12-01", project: "Kids", about: null, assignee: null, notes: "" });
    const { listed } = await boardCandidates({ tasks, calendar, today: "2026-11-25", log: memoryLogger() });
    expect(CANDIDATE_DAYS_AHEAD).toBe(42);
    expect(listed.map((c) => [c.ref, c.title])).toEqual([
      ["E1", "Soon"],
      ["T1", "Due soon"],
      ["T2", "Undated"],
    ]);
  });

  it("withRefs numbers events and tasks separately, in order", () => {
    expect(withRefs([{ kind: "event" }, { kind: "task" }, { kind: "event" }]).map((i) => i.ref)).toEqual(["E1", "T1", "E2"]);
  });
});
