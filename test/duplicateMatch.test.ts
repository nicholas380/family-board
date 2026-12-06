import { describe, expect, it } from "vitest";
import { ActivityFileSchema, ActivityLog, type ActivityRecord } from "../src/activity/log.js";
import { hintedRefs, titleSimilarity, TITLE_MATCH_THRESHOLD, withoutHint } from "../src/changes/match.js";
import { EmailExtractionSchema, type EmailExtraction, type ExtractedEvent, type ProposedEvent } from "../src/domain/types.js";
import { EmailJob } from "../src/email/job.js";
import type { ShareExtractionRequest } from "../src/integrations/types.js";
import type { VersionedStore } from "../src/integrations/versioned.js";
import { memoryLogger } from "../src/log.js";
import { ShareService } from "../src/share/service.js";
import { email, FakeEmailExtractor, FakeGmail, FakeProcessedStore, recorded } from "./emailFakes.js";
import { event, extraction, FakeCalendarStore, FakeTaskStore, fixedRules } from "./fakes.js";

/**
 * A new event that's already on the board under another title (#115). All
 * names, dates and places are made up.
 */

const NOW = new Date("2026-11-23T09:00:00Z");
const RULES = "Trusted senders: school.example.sch.uk";
/** Writes that would touch a person's event. None may happen. */
const PERSON_WRITES = /^calendar\.(update|remove|appendNote|setAbout|editOnBoard)$/;

class MemoryObject<T> implements VersionedStore<T> {
  generation = 1;
  constructor(public value: T) {}
  async load() {
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: T, generation: string) {
    if (generation !== String(this.generation)) return null;
    this.value = structuredClone(value);
    this.generation++;
    return String(this.generation);
  }
}

function activityLog() {
  const store = new MemoryObject<ActivityRecord[]>([]);
  let n = 0;
  const activity = new ActivityLog({ store, log: memoryLogger(), now: () => NOW, newId: () => `a${++n}` });
  return { activity, records: () => ActivityFileSchema.parse(store.value) };
}

const allDay = (o: Partial<ProposedEvent> = {}): ProposedEvent => ({
  title: "Winter disco", date: "2026-12-04", startTime: null, endTime: null, location: null, about: null, details: "", ...o,
});

/** The disco as a school letter describes it. */
const disco = (o: Partial<ExtractedEvent> = {}) =>
  event({ title: "Winter disco", date: "2026-12-04", startTime: "18:00", endTime: "19:30", location: "School hall", details: "Tickets £2 at the door.", ...o });

const answer = (a: Partial<EmailExtraction>) =>
  EmailExtractionSchema.parse({ ...extraction(), updates: [], cancellations: [], suggestions: [], ...a });

async function runEmail(
  calendar: FakeCalendarStore,
  answerFor: (refs: Map<string, string>) => Partial<EmailExtraction>,
  o: { activity?: ActivityLog; tasks?: FakeTaskStore; ids?: string[] } = {},
) {
  const calls: string[] = [];
  const log = memoryLogger();
  const tasks = o.tasks ?? new FakeTaskStore();
  const job = new EmailJob({
    gmail: new FakeGmail((o.ids ?? ["m1"]).map((id) => email({ id, subject: "Winter disco letter" }))),
    state: new FakeProcessedStore(),
    extractor: new FakeEmailExtractor((req) => answer(answerFor(new Map(req.existing.map((e) => [e.title, e.ref]))))),
    tasks: recorded("tasks", tasks, calls),
    calendar: recorded("calendar", calendar, calls),
    rules: fixedRules(RULES),
    timeZone: "Europe/London",
    maxPerRun: 10,
    now: () => NOW,
    log,
    activity: o.activity,
  });
  const summary = await job.run();
  return { summary, calls, log, tasks };
}

describe("titleSimilarity", () => {
  it.each([
    ["Winter disco", "School winter disco!", 1],
    ["Panto trip", "Panto trip and pick up", 1],
    ["Winter lunch", "Winter disco", 0.5],
    ["Swimming", "Football", 0],
    ["The trip", "Trip", 1],
  ])("%s ~ %s = %d", (a, b, score) => {
    expect(titleSimilarity(a, b)).toBe(score);
  });

  it("puts a different event on the same day below the threshold", () => {
    expect(titleSimilarity("Winter lunch", "Winter disco")).toBeLessThan(TITLE_MATCH_THRESHOLD);
  });
});

describe("Claude's duplicate hint", () => {
  it("finds the ref, and the note comes out of the details", () => {
    const e = disco({ details: "Tickets £2. May duplicate E12. Bring a torch." });
    expect(hintedRefs(e)).toEqual(["E12"]);
    expect(withoutHint(e.details)).toBe("Tickets £2. Bring a torch.");
  });

  it("ignores a ref that isn't a duplicate note", () => {
    expect(hintedRefs(disco({ details: "Same day as the fair." }))).toEqual([]);
  });
});

describe("an email for an event already on the board", () => {
  it("suggests the missing details on a person's event, and adds no event", async () => {
    const calendar = new FakeCalendarStore();
    const theirs = calendar.addByPerson(allDay({ title: "School winter disco" }));
    const a = activityLog();
    const { calls, summary } = await runEmail(calendar, () => ({ events: [disco()] }), { activity: a.activity });

    expect(calls).not.toContain("calendar.add");
    expect(calls.filter((c) => PERSON_WRITES.test(c))).toEqual([]);
    expect(calendar.events).toEqual([theirs]);
    expect(summary).toMatchObject({ eventsAdded: 0, duplicatesSkipped: 1 });
    expect(a.records()).toEqual([
      expect.objectContaining({
        action: "suggested",
        item: { kind: "event", id: theirs.id, title: "School winter disco" },
        change: {
          startTime: { from: null, to: "18:00" },
          endTime: { from: null, to: "19:30" },
          location: { from: null, to: "School hall" },
          details: { from: null, to: "Tickets £2 at the door." },
        },
      }),
    ]);
  });

  it("adds a new event for a different title on the same day", async () => {
    const calendar = new FakeCalendarStore();
    calendar.addByPerson(allDay({ title: "Winter lunch" }));
    await runEmail(calendar, () => ({ events: [disco()] }));
    expect(calendar.events.map((e) => e.title)).toEqual(["Winter lunch", "Winter disco"]);
  });

  it("adds a new event for the same title on another day", async () => {
    const calendar = new FakeCalendarStore();
    calendar.addByPerson(allDay({ date: "2026-12-05" }));
    await runEmail(calendar, () => ({ events: [disco()] }));
    expect(calendar.events.filter((e) => e.date === "2026-12-04").map((e) => e.title)).toEqual(["Winter disco"]);
  });

  it("does nothing when the person's event already has it all, and logs only a count", async () => {
    const calendar = new FakeCalendarStore();
    calendar.addByPerson(allDay({ startTime: "18:00", endTime: "19:00", location: "Hall", details: "Bring a pound." }));
    const a = activityLog();
    const { calls, log, summary } = await runEmail(calendar, () => ({ events: [disco()] }), { activity: a.activity });

    expect(calls.filter((c) => /^calendar\.(add|update)$/.test(c))).toEqual([]);
    expect(a.records()).toEqual([]);
    expect(summary).toMatchObject({ eventsAdded: 0, duplicatesSkipped: 1 });
    const skipped = log.lines.find((l) => l.message === "email.duplicate_skipped");
    expect(skipped?.fields).toMatchObject({ count: 1 });
    expect(JSON.stringify(log.lines)).not.toMatch(/disco|Winter disco letter/i);
  });

  it("adds a Check task, and no event, when two events could be the one", async () => {
    const calendar = new FakeCalendarStore();
    calendar.addByPerson(allDay({ title: "Winter disco (infants)" }));
    calendar.addByPerson(allDay({ title: "Winter disco (juniors)" }));
    const { tasks, calls } = await runEmail(calendar, () => ({ events: [disco()] }));

    expect(calls).not.toContain("calendar.add");
    expect(tasks.tasks).toEqual([
      expect.objectContaining({ title: expect.stringMatching(/^Check: Winter disco on 2026-12-04: /), proposed: true }),
    ]);
  });

  it("updates Family Board's own event through the change engine, not as a suggestion", async () => {
    const calendar = new FakeCalendarStore();
    const ours = await calendar.add(allDay({ title: "Winter disco!" }), { proposed: false });
    const a = activityLog();
    const { summary } = await runEmail(calendar, () => ({ events: [disco()] }), { activity: a.activity });

    expect(calendar.events).toHaveLength(1);
    expect(await calendar.get(ours.id)).toMatchObject({ title: "Winter disco!", startTime: "18:00", endTime: "19:30", location: "School hall" });
    expect(summary).toMatchObject({ eventsAdded: 0, updated: 1 });
    expect(a.records().map((r) => r.action)).not.toContain("suggested");
  });

  it("takes Claude's hint for a weaker title match on the same day", async () => {
    const calendar = new FakeCalendarStore();
    const theirs = calendar.addByPerson(allDay({ title: "Winter lunch" }));
    const a = activityLog();
    const { calls } = await runEmail(
      calendar,
      (refs) => ({ events: [disco({ title: "Winter dinner", location: null, details: `May duplicate ${refs.get("Winter lunch")}.` })] }),
      { activity: a.activity },
    );

    expect(calls).not.toContain("calendar.add");
    const [record] = a.records();
    expect(record).toMatchObject({ action: "suggested", item: { id: theirs.id } });
    expect(record!.change).not.toHaveProperty("details");
  });

  it("never takes the hint to another day", async () => {
    const calendar = new FakeCalendarStore();
    calendar.addByPerson(allDay({ date: "2026-12-05" }));
    await runEmail(calendar, (refs) => ({ events: [disco({ details: `May duplicate ${refs.get("Winter disco")}.` })] }));
    const added = calendar.events.find((e) => e.createdByService);
    expect(added).toMatchObject({ date: "2026-12-04" });
    expect(added!.details).not.toContain("duplicate");
  });

  it("links a prep task to the person's event it matched", async () => {
    const calendar = new FakeCalendarStore();
    const theirs = calendar.addByPerson(allDay());
    const { tasks } = await runEmail(calendar, () => ({
      events: [disco()],
      tasks: [{ title: "Buy disco ticket", dueDate: "2026-12-03", project: "School", about: null, assignee: null, notes: "", inferred: false, assumed: null, rule: null, forEvent: 0 }],
    }));
    expect(tasks.tasks).toEqual([expect.objectContaining({ title: "Buy disco ticket", forEventId: theirs.id })]);
  });

  it("suggests once across emails and retries", async () => {
    const calendar = new FakeCalendarStore();
    calendar.addByPerson(allDay());
    const a = activityLog();
    await runEmail(calendar, () => ({ events: [disco()] }), { activity: a.activity, ids: ["m1", "m2"] });
    await runEmail(calendar, () => ({ events: [disco()] }), { activity: a.activity, ids: ["m3"] });
    expect(a.records().filter((r) => r.action === "suggested")).toHaveLength(1);
    expect(calendar.events).toHaveLength(1);
  });
});

describe("a shared file for an event already on the board", () => {
  it("suggests the missing details on a person's event, and says it's already there", async () => {
    const calendar = new FakeCalendarStore();
    const theirs = calendar.addByPerson(allDay({ title: "School winter disco" }));
    const a = activityLog();
    const calls: string[] = [];
    const service = new ShareService({
      extractor: { extract: async (_r: ShareExtractionRequest) => answer({ events: [disco()] }) },
      tasks: recorded("tasks", new FakeTaskStore(), calls),
      calendar: recorded("calendar", calendar, calls),
      rules: fixedRules(""),
      timeZone: "Europe/London",
      now: () => NOW,
      log: memoryLogger(),
      activity: a.activity,
    });
    const { summary } = await service.share({ kind: "pdf", mediaType: "application/pdf", bytes: new Uint8Array([1]), note: null, from: "Sam" });

    expect(calls).not.toContain("calendar.add");
    expect(calls.filter((c) => PERSON_WRITES.test(c))).toEqual([]);
    expect(summary).toMatch(/already on the board/);
    expect(a.records()).toEqual([expect.objectContaining({ action: "suggested", item: expect.objectContaining({ id: theirs.id }) })]);
  });
});
