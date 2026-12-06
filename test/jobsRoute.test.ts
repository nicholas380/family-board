import { generateKeyPairSync, sign } from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { IdTokenVerifier } from "../src/auth/oidc.js";
import type { EmailJobSummary } from "../src/email/job.js";
import { memoryLogger } from "../src/log.js";

/**
 * The OIDC check uses google-auth-library's real verification code, with a
 * key made here instead of Google's published certificates, so no network.
 */

const AUDIENCE = "https://family-board-abc123-nw.a.run.app";
const SCHEDULER = "family-board-scheduler@project.iam.gserviceaccount.com";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PUBLIC_PEM = publicKey.export({ type: "spki", format: "pem" }).toString();

function idToken(claims: Record<string, unknown>, key = privateKey): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: "test-key" };
  const payload = {
    iss: "https://accounts.google.com",
    aud: AUDIENCE,
    sub: "1234567890",
    email: SCHEDULER,
    email_verified: true,
    iat: now,
    exp: now + 3600,
    ...claims,
  };
  const encode = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const signingInput = `${encode(header)}.${encode(payload)}`;
  return `${signingInput}.${sign("sha256", Buffer.from(signingInput), key).toString("base64url")}`;
}

/** Same checks as googleIdTokenVerifier, against our test key. */
const verifier: IdTokenVerifier = async (token) =>
  (
    await new OAuth2Client().verifySignedJwtWithCertsAsync(token, { "test-key": PUBLIC_PEM }, AUDIENCE, [
      "https://accounts.google.com",
      "accounts.google.com",
    ])
  ).getPayload();

const SUMMARY: EmailJobSummary = {
  seen: 2, processed: 2, skipped: 0, failed: 0, tasksAdded: 1, eventsAdded: 1, duplicatesSkipped: 0,
  updated: 0, cancelled: 0, checks: 0, stopped: null,
};

function setup() {
  let runs = 0;
  const options: { lookbackDays?: number }[] = [];
  const log = memoryLogger();
  const app = createApp({
    jobs: {
      verifyIdToken: verifier,
      schedulerEmail: SCHEDULER,
      runEmailJob: async (o) => {
        runs++;
        options.push(o);
        return SUMMARY;
      },
      log,
    },
  });
  const post = (token: string | null, query = "") =>
    app.request(`/jobs/email${query}`, {
      method: "POST",
      headers: token === null ? {} : { Authorization: `Bearer ${token}` },
    });
  return { post, log, runs: () => runs, options };
}

describe("POST /jobs/email?lookbackDays", () => {
  it("uses the normal window when it isn't given", async () => {
    const { post, options } = setup();
    expect((await post(idToken({}))).status).toBe(200);
    expect(options).toEqual([{}]);
  });

  it("passes a lookback of up to 28 days to one run", async () => {
    const { post, options } = setup();
    expect((await post(idToken({}), "?lookbackDays=28")).status).toBe(200);
    expect(options).toEqual([{ lookbackDays: 28 }]);
  });

  it.each(["0", "29", "42", "7.5", "-3", "abc", "", "1e1"])("refuses lookbackDays=%s without running", async (v) => {
    const { post, runs } = setup();
    expect((await post(idToken({}), `?lookbackDays=${v}`)).status).toBe(400);
    expect(runs()).toBe(0);
  });

  it("still needs the scheduler's token", async () => {
    const { post, runs } = setup();
    expect((await post(null, "?lookbackDays=28")).status).toBe(401);
    expect(runs()).toBe(0);
  });
});

describe("POST /jobs/email", () => {
  it("runs the job for Cloud Scheduler's token and returns the counts", async () => {
    const { post, runs } = setup();
    const res = await post(idToken({}));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(SUMMARY);
    expect(runs()).toBe(1);
  });

  it.each([
    ["no token", null, "missing-token"],
    ["a token for another audience", idToken({ aud: "https://someone-else.run.app" }), "invalid-token"],
    ["a token for another account", idToken({ email: "intruder@project.iam.gserviceaccount.com" }), "wrong-email"],
    ["an unverified email", idToken({ email_verified: false }), "email-not-verified"],
    ["an expired token", idToken({ iat: 1_000_000, exp: 1_003_600 }), "invalid-token"],
    ["a token signed with another key", idToken({}, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey), "invalid-token"],
    ["a token from another issuer", idToken({ iss: "https://evil.example" }), "invalid-token"],
    ["something that isn't a JWT", "not-a-jwt", "invalid-token"],
  ])("refuses %s with a 401, logging only the reason", async (_name, token, reason) => {
    const { post, log, runs } = setup();
    const res = await post(token);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Unauthorized" });
    expect(runs()).toBe(0);
    expect(log.lines).toEqual([{ severity: "WARNING", message: "jobs.unauthorized", fields: { reason } }]);
  });

  it("answers 503 when the job isn't configured, without affecting other routes", async () => {
    const app = createApp();
    const res = await app.request("/jobs/email", { method: "POST" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Not configured" });
    expect((await app.request("/health")).status).toBe(200);
  });
});

describe("POST /jobs/capture (#143)", () => {
  const JOB = { id: "0f8c2a4e-1b2c-4d5e-8f90-123456789abc", text: "add swimming on Saturday", from: "Alexa", sortingTaskId: "t1" };
  function capture(run?: (job: unknown) => Promise<string>) {
    const jobs: unknown[] = [];
    const app = createApp({
      jobs: {
        verifyIdToken: verifier,
        schedulerEmail: SCHEDULER,
        runEmailJob: async () => SUMMARY,
        log: memoryLogger(),
        runLaterCapture: run ? async (job) => (jobs.push(job), run(job)) : undefined,
      },
    });
    const post = (token: string | null, body: unknown) =>
      app.request("/jobs/capture", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(token === null ? {} : { Authorization: `Bearer ${token}` }) },
        body: JSON.stringify(body),
      });
    return { post, jobs };
  }

  it("runs the queued capture for the scheduler's token", async () => {
    const { post, jobs } = capture(async () => "done");
    const res = await post(idToken({}), JOB);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "done" });
    expect(jobs).toEqual([JOB]);
  });

  it("refuses anyone else, and a job that isn't one", async () => {
    const { post, jobs } = capture(async () => "done");
    expect((await post(null, JOB)).status).toBe(401);
    expect((await post(idToken({ email: "someone@example.com" }), JOB)).status).toBe(401);
    expect((await post(idToken({}), { ...JOB, id: "not-a-uuid" })).status).toBe(400);
    expect((await post(idToken({}), { ...JOB, text: "x".repeat(10_001) })).status).toBe(400);
    expect((await post(idToken({}), { ...JOB, source: "email" })).status).toBe(400);
    expect(jobs).toEqual([]);
  });

  it("takes a long ChatGPT capture (#183)", async () => {
    const { post, jobs } = capture(async () => "done");
    const chat = { ...JOB, text: "x".repeat(10_000), from: "Alex", source: "chat" };
    expect((await post(idToken({}), chat)).status).toBe(200);
    expect(jobs).toEqual([chat]);
  });

  it("answers 503 when background captures aren't set up, and 500 if the job couldn't run", async () => {
    expect((await capture().post(idToken({}), JOB)).status).toBe(503);
    expect((await capture(async () => { throw new Error("gcs"); }).post(idToken({}), JOB)).status).toBe(500);
  });
});
