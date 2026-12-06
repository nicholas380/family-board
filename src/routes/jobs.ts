import { Hono } from "hono";
import { z } from "zod";
import { checkSchedulerToken, type IdTokenVerifier } from "../auth/oidc.js";
import { checkQuiet, type HeartbeatStore } from "../email/heartbeat.js";
import type { EmailJobSummary } from "../email/job.js";
import { MAX_LOOKBACK_DAYS } from "../integrations/gmail.js";
import type { LaterCaptureJob } from "../integrations/types.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";
import { CHAT_MAX_CHARS } from "./chat.js";

/**
 * POST /jobs/email: run the email job. Called hourly by Cloud Scheduler with
 * an OIDC token, which is checked here before anything else. Each successful
 * run is recorded in the heartbeat.
 *
 * `?lookbackDays=N` (1 to 28) widens Gmail's search from the usual 7 days,
 * for one manually triggered run after a reset (docs/calendar-import.md,
 * "Clean run"). It is never set on the scheduler. It changes only which
 * emails are fetched, not what the job may do with them.
 *
 * POST /jobs/heartbeat: called every 30 minutes by Cloud Scheduler, with the
 * same check. Logs an ERROR (email.job_quiet), once per quiet spell, when
 * the email job hasn't succeeded for 3 hours during the day.
 *
 * POST /jobs/capture: an Alexa or ChatGPT capture finishing in the background (#143, #183),
 * queued by Cloud Tasks with the same OIDC check. Answers 200 once it has
 * run, whatever the outcome (the result is in the capture's record), so a
 * capture isn't run twice; 500 only if it couldn't run at all.
 */

export interface JobsDeps {
  verifyIdToken: IdTokenVerifier;
  schedulerEmail: string;
  runEmailJob: (options: { lookbackDays?: number }) => Promise<EmailJobSummary>;
  log?: Logger;
  /** Where the last successful run is recorded. Without it, /jobs/heartbeat answers 503. */
  heartbeat?: HeartbeatStore;
  timeZone?: string;
  now?: () => Date;
  /** Runs a background Alexa capture. Without it, /jobs/capture answers 503. */
  runLaterCapture?: (job: LaterCaptureJob) => Promise<string>;
}

/** The queued job, as capture/later.ts sends it. The words are still untrusted. */
const LaterJobSchema = z.object({
  id: z.string().uuid(),
  text: z.string().min(1).max(CHAT_MAX_CHARS),
  from: z.string().min(1).max(40),
  sortingTaskId: z.string().min(1).max(64).nullable(),
  source: z.literal("chat").optional(),
  via: z.literal("Claude").optional(),
});

/** Absent, or a whole number of days from 1 to MAX_LOOKBACK_DAYS. */
const LookbackSchema = z
  .string()
  .regex(/^[0-9]{1,2}$/)
  .transform(Number)
  .pipe(z.number().int().min(1).max(MAX_LOOKBACK_DAYS))
  .optional();

/** `deps` is null when the job's settings aren't set: it then answers 503. */
export function jobsRoute(deps: JobsDeps | null): Hono {
  const route = new Hono();

  if (!deps) {
    route.post("/email", (c) => c.json({ error: "Not configured" }, 503));
    route.post("/heartbeat", (c) => c.json({ error: "Not configured" }, 503));
    route.post("/capture", (c) => c.json({ error: "Not configured" }, 503));
    return route;
  }

  const log = deps.log ?? defaultLog;
  const clock = deps.now ?? (() => new Date());
  let running = false;

  route.post("/email", async (c) => {
    const check = await checkSchedulerToken(c.req.header("Authorization"), deps.verifyIdToken, deps.schedulerEmail);
    if (!check.ok) {
      log.warn("jobs.unauthorized", { reason: check.reason });
      return c.json({ error: "Unauthorized" }, 401);
    }

    const lookback = LookbackSchema.safeParse(c.req.query("lookbackDays"));
    if (!lookback.success) return c.json({ error: `lookbackDays must be a whole number from 1 to ${MAX_LOOKBACK_DAYS}` }, 400);
    const lookbackDays = lookback.data;

    // One run at a time on this instance. Across instances, the state
    // file's generation check stops overlapping runs clobbering each other.
    if (running) return c.json({ error: "Already running" }, 409);
    running = true;
    let summary: EmailJobSummary;
    try {
      if (lookbackDays !== undefined) log.info("email.lookback_run", { lookbackDays });
      summary = await deps.runEmailJob(lookbackDays !== undefined ? { lookbackDays } : {});
    } catch (err) {
      log.error("email.run_failed", { error: errorKind(err) });
      return c.json({ error: "Job failed" }, 500);
    } finally {
      running = false;
    }
    if (deps.heartbeat) {
      // A failure to record it shouldn't fail the run; the quiet check would catch it if it kept happening.
      await deps.heartbeat
        .save({ lastSuccessAt: clock().toISOString(), alertedFor: null })
        .catch((err: unknown) => log.warn("email.heartbeat_save_failed", { error: errorKind(err) }));
    }
    return c.json(summary);
  });

  route.post("/capture", async (c) => {
    const check = await checkSchedulerToken(c.req.header("Authorization"), deps.verifyIdToken, deps.schedulerEmail);
    if (!check.ok) {
      log.warn("jobs.unauthorized", { reason: check.reason });
      return c.json({ error: "Unauthorized" }, 401);
    }
    if (!deps.runLaterCapture) return c.json({ error: "Not configured" }, 503);
    const job = LaterJobSchema.safeParse(await c.req.json().catch(() => null));
    // A bad body won't get better on a retry; the queue gives up after its few attempts.
    if (!job.success) {
      log.warn("capture_later.bad_job", { issues: job.error.issues.map((i) => i.path.join(".")).join(", ") });
      return c.json({ error: "Bad request" }, 400);
    }
    try {
      return c.json({ status: await deps.runLaterCapture(job.data) });
    } catch (err) {
      log.error("capture_later.failed", { error: errorKind(err) });
      return c.json({ error: "Job failed" }, 500);
    }
  });

  route.post("/heartbeat", async (c) => {
    const check = await checkSchedulerToken(c.req.header("Authorization"), deps.verifyIdToken, deps.schedulerEmail);
    if (!check.ok) {
      log.warn("jobs.unauthorized", { reason: check.reason });
      return c.json({ error: "Unauthorized" }, 401);
    }
    if (!deps.heartbeat) return c.json({ error: "Not configured" }, 503);

    const result = checkQuiet(await deps.heartbeat.load(), clock(), deps.timeZone ?? "Europe/London");
    if (result.alert) {
      log.error("email.job_quiet", {
        hoursSinceLastRun: result.hoursSince,
        neverRun: result.hoursSince === null,
        hint: "No successful email job run for 3 hours. Check Cloud Scheduler (family-board-email) and the Cloud Run logs.",
      });
      await deps.heartbeat.save(result.next);
    }
    return c.json({ quiet: result.quiet, alerted: result.alert });
  });

  return route;
}
