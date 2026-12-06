import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { checkQuiet, type Heartbeat, type HeartbeatStore } from "../src/email/heartbeat.js";
import type { EmailJobSummary } from "../src/email/job.js";
import { memoryLogger } from "../src/log.js";

const TZ = "Europe/London";
const at = (iso: string) => new Date(iso);

describe("checkQuiet", () => {
  const ran = (iso: string | null, alertedFor: string | null = null): Heartbeat => ({ lastSuccessAt: iso, alertedFor });

  it("is fine when the last run was recent", () => {
    expect(checkQuiet(ran("2026-11-23T12:00:00Z"), at("2026-11-23T14:30:00Z"), TZ)).toMatchObject({ quiet: false, alert: false });
  });

  it("alerts after 3 hours without a successful run in the daytime, once per quiet spell", () => {
    const first = checkQuiet(ran("2026-11-23T10:00:00Z"), at("2026-11-23T13:30:00Z"), TZ);
    expect(first).toMatchObject({ quiet: true, alert: true, hoursSince: 3 });
    expect(first.next.alertedFor).toBe("2026-11-23T10:00:00Z");
    const again = checkQuiet(first.next, at("2026-11-23T14:00:00Z"), TZ);
    expect(again).toMatchObject({ quiet: true, alert: false });
  });

  it("starts a new spell after a later successful run goes quiet too", () => {
    const old = ran("2026-11-23T10:00:00Z", "2026-11-23T10:00:00Z");
    expect(checkQuiet({ ...old, lastSuccessAt: "2026-11-23T14:00:00Z" }, at("2026-11-23T17:30:00Z"), TZ).alert).toBe(true);
  });

  it("stays quiet itself outside 09:00 to midnight London time", () => {
    expect(checkQuiet(ran("2026-11-22T20:00:00Z"), at("2026-11-23T08:30:00Z"), TZ)).toMatchObject({ quiet: false, alert: false });
    expect(checkQuiet(ran("2026-11-23T16:00:00Z"), at("2026-11-23T21:30:00Z"), TZ)).toMatchObject({ quiet: true });
    expect(checkQuiet(ran("2026-11-23T16:00:00Z"), at("2026-11-24T00:30:00Z"), TZ)).toMatchObject({ quiet: false });
    // In summer time, 08:30 UTC is 09:30 in London: daytime.
    expect(checkQuiet(ran("2026-06-15T04:00:00Z"), at("2026-06-15T08:30:00Z"), TZ)).toMatchObject({ quiet: true });
  });

  it("alerts once if the job has never succeeded", () => {
    const first = checkQuiet(ran(null), at("2026-11-23T12:00:00Z"), TZ);
    expect(first).toMatchObject({ quiet: true, alert: true, hoursSince: null });
    expect(checkQuiet(first.next, at("2026-11-23T12:30:00Z"), TZ).alert).toBe(false);
  });
});

class MemoryHeartbeat implements HeartbeatStore {
  value: Heartbeat = { lastSuccessAt: null, alertedFor: null };
  failSave = false;
  async load() {
    return { ...this.value };
  }
  async save(h: Heartbeat) {
    if (this.failSave) throw new Error("bucket gone");
    this.value = { ...h };
  }
}

const SUMMARY: EmailJobSummary = {
  seen: 0, processed: 0, skipped: 0, failed: 0, tasksAdded: 0, eventsAdded: 0, duplicatesSkipped: 0,
  updated: 0, cancelled: 0, checks: 0, stopped: null,
};

function setup(options: { now: Date; fail?: boolean; tokenOk?: boolean }) {
  const log = memoryLogger();
  const heartbeat = new MemoryHeartbeat();
  const app = createApp({
    jobs: {
      // The real OIDC check is covered in jobsRoute.test.ts; here a token is simply good or not.
      verifyIdToken: async (token) => (token === "good" ? { email: "scheduler@x", email_verified: true } : undefined),
      schedulerEmail: "scheduler@x",
      runEmailJob: async () => {
        if (options.fail) throw new Error("boom");
        return SUMMARY;
      },
      log,
      heartbeat,
      timeZone: TZ,
      now: () => options.now,
    },
  });
  const call = (path: string, token = "good") => app.request(path, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  return { log, heartbeat, call };
}

describe("/jobs/email records the heartbeat", () => {
  it("on a successful run, clearing any earlier alert", async () => {
    const s = setup({ now: at("2026-11-23T12:00:00Z") });
    s.heartbeat.value = { lastSuccessAt: "2026-11-23T05:00:00Z", alertedFor: "2026-11-23T05:00:00Z" };
    expect((await s.call("/jobs/email")).status).toBe(200);
    expect(s.heartbeat.value).toEqual({ lastSuccessAt: "2026-11-23T12:00:00.000Z", alertedFor: null });
  });

  it("not on a failed run", async () => {
    const s = setup({ now: at("2026-11-23T12:00:00Z"), fail: true });
    expect((await s.call("/jobs/email")).status).toBe(500);
    expect(s.heartbeat.value.lastSuccessAt).toBeNull();
  });

  it("still answers OK if the heartbeat can't be saved", async () => {
    const s = setup({ now: at("2026-11-23T12:00:00Z") });
    s.heartbeat.failSave = true;
    expect((await s.call("/jobs/email")).status).toBe(200);
    expect(s.log.lines.some((l) => l.message === "email.heartbeat_save_failed")).toBe(true);
  });
});

describe("/jobs/heartbeat", () => {
  it("logs one ERROR for a quiet spell", async () => {
    const s = setup({ now: at("2026-11-23T14:00:00Z") });
    s.heartbeat.value = { lastSuccessAt: "2026-11-23T10:00:00Z", alertedFor: null };
    expect(await (await s.call("/jobs/heartbeat")).json()).toEqual({ quiet: true, alerted: true });
    expect(await (await s.call("/jobs/heartbeat")).json()).toEqual({ quiet: true, alerted: false });
    const errors = s.log.lines.filter((l) => l.severity === "ERROR");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: "email.job_quiet", fields: { hoursSinceLastRun: 4, neverRun: false } });
  });

  it("says nothing when all is well", async () => {
    const s = setup({ now: at("2026-11-23T14:00:00Z") });
    s.heartbeat.value = { lastSuccessAt: "2026-11-23T13:00:00Z", alertedFor: null };
    expect(await (await s.call("/jobs/heartbeat")).json()).toEqual({ quiet: false, alerted: false });
    expect(s.log.lines).toEqual([]);
  });

  it("needs the scheduler's token", async () => {
    const s = setup({ now: at("2026-11-23T14:00:00Z") });
    expect((await s.call("/jobs/heartbeat", "bad")).status).toBe(401);
  });

  it("answers 503 when the jobs aren't set up", async () => {
    const app = createApp({ jobs: null });
    expect((await app.request("/jobs/heartbeat", { method: "POST" })).status).toBe(503);
  });
});
