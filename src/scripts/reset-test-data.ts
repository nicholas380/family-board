/**
 * Empties what testing left behind, for a clean run before go-live.
 *
 *   npm run reset-test-data                              # dry run: counts only, changes nothing
 *   npm run reset-test-data -- --apply                   # asks for the total back, then does it
 *   npm run reset-test-data -- --only email --since 2026-11-10
 *
 * Run by hand from Cloud Shell as family-board-runner (see
 * docs/calendar-import.md, "Clean run"). Pause the family-board-email and
 * family-board-heartbeat schedulers first. Prints counts and key names only,
 * never titles, subjects or other text, so the output is safe to paste.
 *
 * Needs, for the parts it runs: GOOGLE_CALENDAR_ID (calendar),
 * TODOIST_API_TOKEN (todoist), STATE_BUCKET (state, email), GMAIL_USER and
 * GMAIL_LABELS (email). The same settings as the service.
 */
import { createInterface } from "node:readline/promises";
import { z } from "zod";
import { loadConfig } from "../config.js";
import { GoogleCalendarAdmin } from "../integrations/calendarAdmin.js";
import { GcsJsonObject, GcsProcessedStore, HEARTBEAT_OBJECT } from "../integrations/gcsState.js";
import { DelegatedGmailToken, GoogleGmailReader } from "../integrations/gmail.js";
import { googleAccessToken, SCOPES, serviceAccountEmail } from "../integrations/google.js";
import { TodoistRestAdmin } from "../integrations/todoistAdmin.js";
import { ACTIVITY_OBJECT } from "../activity/log.js";
import { BOARD_STATE_OBJECT } from "../board/state.js";
import { errorKind } from "../log.js";
import { localNow } from "../time.js";
import { parseArgs, ResetRefused, runReset, USAGE, type ResetDeps } from "../reset/testData.js";

const config = loadConfig(process.env);
const today = localNow(new Date(), config.TIMEZONE).date;
const parsed = parseArgs(process.argv.slice(2), today);
if ("error" in parsed) {
  console.error(parsed.error);
  for (const line of USAGE) console.error(line);
  process.exit(1);
}
const options = { ...parsed, timeZone: config.TIMEZONE };

const storage = googleAccessToken([SCOPES.storage]);
const bucket = config.STATE_BUCKET;
const deps: ResetDeps = {};
if (config.GOOGLE_CALENDAR_ID) {
  deps.calendar = {
    id: config.GOOGLE_CALENDAR_ID,
    admin: new GoogleCalendarAdmin({ calendarId: config.GOOGLE_CALENDAR_ID, getAccessToken: googleAccessToken([SCOPES.calendar]) }),
  };
}
if (config.TODOIST_API_TOKEN) deps.todoist = new TodoistRestAdmin({ token: config.TODOIST_API_TOKEN });
if (bucket) {
  const object = <T>(name: string, schema: z.ZodType<T>, empty: () => T) =>
    new GcsJsonObject<T>({ bucket, object: name, schema, empty, getAccessToken: storage });
  deps.state = {
    // Loose on purpose: keys this script doesn't know are written back untouched.
    board: object(BOARD_STATE_OBJECT, z.record(z.string(), z.unknown()), () => ({})),
    activity: object(ACTIVITY_OBJECT, z.array(z.unknown()), () => []),
    heartbeat: object(HEARTBEAT_OBJECT, z.object({ lastSuccessAt: z.string().nullable(), alertedFor: z.string().nullable() }), () => ({
      lastSuccessAt: null,
      alertedFor: null,
    })),
  };
}
if (bucket && config.GMAIL_USER && config.GMAIL_LABELS) {
  const token = new DelegatedGmailToken({
    subject: config.GMAIL_USER,
    getServiceAccountEmail: serviceAccountEmail(),
    getAdcToken: googleAccessToken([SCOPES.iam]),
  });
  deps.email = {
    gmail: new GoogleGmailReader({ labels: config.GMAIL_LABELS, getAccessToken: token.getToken }),
    processed: new GcsProcessedStore({ bucket, getAccessToken: storage }),
  };
}

const rl = createInterface({ input: process.stdin, output: process.stdout });
try {
  const ok = await runReset(deps, options, { print: (line) => console.log(line), ask: (q) => rl.question(q) });
  if (!ok) process.exitCode = 1;
} catch (err) {
  // Our own refusals say what to do; anything else is named by kind only, never its text.
  console.error(err instanceof ResetRefused ? err.message : `Stopped: ${errorKind(err)}. Parts already done stay done; running again picks up what's left.`);
  process.exitCode = 1;
} finally {
  rl.close();
}
