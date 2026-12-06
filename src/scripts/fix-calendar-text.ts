/**
 * Fixes garbled characters (e.g. "Santaâ€™s" for "Santa’s") and trailing
 * spaces in the Family calendar's event titles, descriptions and locations.
 * Mostly left by importing the old iCloud calendar's .ics file.
 *
 *   npm run fix-calendar-text                         # dry run: lists what would change
 *   npm run fix-calendar-text -- --apply              # changes them
 *   npm run fix-calendar-text -- --strip-times        # dry run, also removing leading times
 *   npm run fix-calendar-text -- --apply --strip-times
 *
 * Needs GOOGLE_CALENDAR_ID (the same setting as the service) and Google
 * credentials that can edit the calendar: see docs/calendar-import.md.
 * Changes only the text fields that need it, on any event (including ones
 * a person made), and never adds Family Board's marker. Prints event text
 * to this terminal only; nothing goes to Cloud Logging.
 */
import { z } from "zod";
import { GoogleCalendarAdmin } from "../integrations/calendarAdmin.js";
import { googleAccessToken, SCOPES } from "../integrations/google.js";
import { applyFixes, formatPlan, formatResult, planFixes } from "../text/calendarFix.js";

const FLAGS = new Set(["--apply", "--strip-times"]);
const args = process.argv.slice(2);
const env = z
  .object({ GOOGLE_CALENDAR_ID: z.string().trim().min(1), TIMEZONE: z.string().trim().min(1).default("Europe/London") })
  .safeParse(process.env);
if (args.some((a) => !FLAGS.has(a)) || !env.success) {
  console.error("Usage: GOOGLE_CALENDAR_ID=<calendar id> npm run fix-calendar-text [-- --apply] [--strip-times]");
  console.error("Without --apply it only lists what would change. See docs/calendar-import.md.");
  process.exit(1);
}
const apply = args.includes("--apply");
const stripTimes = args.includes("--strip-times");

const admin = new GoogleCalendarAdmin({
  calendarId: env.data.GOOGLE_CALENDAR_ID,
  getAccessToken: googleAccessToken([SCOPES.calendar]),
});

try {
  const events = await admin.listAll();
  console.log(`Read ${events.length} events (repeating series counted once).\n`);
  const plan = planFixes(events, { timeZone: env.data.TIMEZONE, stripTimes });
  for (const line of formatPlan(plan, { apply, stripTimes })) console.log(line);
  if (apply && plan.fixes.length > 0) {
    const result = await applyFixes(admin, plan.fixes, {
      onProgress: (done, total) => {
        if (done % 25 === 0 && done < total) console.log(`  ${done} of ${total}…`);
      },
    });
    for (const line of formatResult(result)) console.log(line);
    if (result.failures.length > 0) process.exitCode = 1;
  }
} catch (err) {
  // The message only: never the request, which carries the access token.
  console.error(`Couldn't read the calendar: ${err instanceof Error ? err.message : String(err)}`);
  console.error("Check GOOGLE_CALENDAR_ID and the credentials (docs/calendar-import.md).");
  process.exitCode = 1;
}
