/**
 * Makes the email job read one or more messages again at its next run.
 *
 *   npm run email-retry -- <gmail message id> [<gmail message id> ...]
 *
 * The ID is in the "Sort out" task's description ("Gmail message …"). This
 * only edits state/email-processed.json in STATE_BUCKET (taking the message
 * out of the done list and clearing its failures); it doesn't touch Gmail,
 * Todoist or the calendar. Run it where Google credentials can write to the
 * bucket, e.g. Cloud Shell: see docs/email-job-setup.md.
 */
import { retryMessages, GMAIL_ID } from "../email/retry.js";
import { GcsProcessedStore } from "../integrations/gcsState.js";
import { googleAccessToken, SCOPES } from "../integrations/google.js";

const ids = process.argv.slice(2).map((a) => a.trim()).filter(Boolean);
const bucket = process.env.STATE_BUCKET?.trim();
if (ids.length === 0 || ids.some((id) => !GMAIL_ID.test(id)) || !bucket) {
  console.error("Usage: STATE_BUCKET=<bucket> npm run email-retry -- <gmail message id> [...]");
  console.error("The message ID is the hex string after \"Gmail message\" in the Sort out task's description.");
  process.exit(1);
}

const store = new GcsProcessedStore({ bucket, getAccessToken: googleAccessToken([SCOPES.storage]) });
const { forgotten, unknown } = await retryMessages(store, ids);
for (const id of forgotten) console.log(`${id}: will be read again at the next run.`);
for (const id of unknown) console.log(`${id}: not in the email job's state (never seen, or already cleared). Nothing to do.`);
