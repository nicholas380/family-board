# Calendar import and fixing garbled text

Importing the old iCloud calendar's `.ics` file into the Google Family calendar left some event text garbled. For example, `Santa’s` came through as `Santaâ` followed by two invisible control characters. `npm run fix-calendar-text` repairs it.

## Final calendar import

On go-live day:

1. Export the iCloud calendar to `.ics` and import it into the Family calendar, as before.
2. Run `npm run fix-calendar-text` (a dry run) as below, and check the list.
3. Run it again with `--apply`.

The board also shows garbled text repaired, so anything missed still reads correctly on the wall screen. That only changes what the board displays; the calendar itself is fixed only by the script.

## What the script changes

For every event in the Family calendar, past and future, it checks the title, description and location. It changes two things:

- **Garbled characters.** It fixes only runs that turn back into valid UTF-8 (see `src/text/mojibake.ts`), so correct text like `pâté` or `Café` is left alone.
- **Trailing spaces.**

A repeating series is fixed once, on its master event. The script doesn't change times, guests, reminders or colours. It never notifies guests and never adds Family Board's "Added by Family Board" marker, so events a person made stay theirs. Events are changed one at a time, with a short pause between them, and the script retries if Google rate-limits it. Running it again only picks up what's still wrong.

Some imported titles start with the event's own time, like `1430 Santa’s grotto`. The dry run lists these separately under "Could also remove the leading time". The script removes that time only if you add `--strip-times`, and only when it matches the event's start time in London.

Event titles are printed to your terminal only. Nothing goes to Cloud Logging.

## Running it from Cloud Shell

The calendar is shared with the service's account, `family-board-runner`, so the script runs as that account through impersonation. No key file is needed. Replace `PROJECT` and `REGION` as in [`email-job-setup.md`](email-job-setup.md), and `YOU@…` with your Google account.

1. **Once:** let your account act as `family-board-runner`. This needs the **Service Account Token Creator** role (`roles/iam.serviceAccountTokenCreator`) on that one account. Project Owner doesn't include it.

   ```bash
   gcloud iam service-accounts add-iam-policy-binding \
     family-board-runner@PROJECT.iam.gserviceaccount.com \
     --member="user:YOU@…" --role="roles/iam.serviceAccountTokenCreator" --project PROJECT
   ```

2. Open **Cloud Shell**, get the code, and sign in as the service account:

   ```bash
   git clone https://github.com/YOUR-ACCOUNT/family_board   # your fork
   cd family_board
   npm ci
   gcloud auth application-default login \
     --impersonate-service-account=family-board-runner@PROJECT.iam.gserviceaccount.com
   ```

   The script asks only for the calendar events scope (`calendar.events`), the same as the service.

3. Use the same calendar ID as the service:

   ```bash
   export GOOGLE_CALENDAR_ID=$(gcloud run services describe family-board --region=REGION --project PROJECT --format=json \
     | jq -r '.spec.template.spec.containers[0].env[] | select(.name=="GOOGLE_CALENDAR_ID") | .value')
   echo "${GOOGLE_CALENDAR_ID:+calendar id set}"
   ```

   If that prints nothing, copy the ID from Google Calendar instead: **Settings → the Family calendar → Integrate calendar → Calendar ID**.

4. Run it:

   ```bash
   npm run fix-calendar-text                           # dry run: lists what would change, writes nothing
   npm run fix-calendar-text -- --apply                # changes them
   npm run fix-calendar-text -- --strip-times          # dry run, also removing leading times
   npm run fix-calendar-text -- --apply --strip-times  # changes those too
   ```

   Any failures are listed at the end, and the rest carry on. Run it again to retry them.

5. **Afterwards** (optional): remove the role from step 1, and sign out of the impersonated credentials with `gcloud auth application-default revoke`.

## Clean run

Empties what testing left behind before the board goes live: the Family calendar, the Todoist tasks, the board's records in the state bucket, and the email job's record of which emails it has read. Then the calendar is imported again and recent school emails are read again from scratch. Do it in this order, from Cloud Shell, signed in as `family-board-runner` (steps 1 and 2 of [Running it from Cloud Shell](#running-it-from-cloud-shell)). Replace `PROJECT`, `REGION` and `SERVICE-URL` as in [`email-job-setup.md`](email-job-setup.md).

1. **Pause the schedulers**, so nothing writes while the reset runs:

   ```bash
   gcloud scheduler jobs pause family-board-email --location REGION --project PROJECT
   gcloud scheduler jobs pause family-board-heartbeat --location REGION --project PROJECT
   ```

2. **Reset.** Load the service's settings, then do a dry run and check the counts:

   ```bash
   ENV=$(gcloud run services describe family-board --region=REGION --project PROJECT --format=json \
     | jq -r '.spec.template.spec.containers[0].env[]')
   for k in GOOGLE_CALENDAR_ID STATE_BUCKET GMAIL_USER GMAIL_LABELS; do
     export $k="$(jq -r --arg k $k 'select(.name==$k) | .value' <<<"$ENV")"
   done
   export TODOIST_API_TOKEN="$(gcloud secrets versions access latest --project PROJECT \
     --secret="$(jq -r 'select(.name=="TODOIST_API_TOKEN") | .valueFrom.secretKeyRef.name' <<<"$ENV")")"

   npm run reset-test-data                  # dry run: counts only, changes nothing
   ```

   It prints counts and key names only, never titles or subjects, so the output is safe to paste. Check:
   - **Calendar:** every event in the Family calendar, past and future (a repeating series counts once). It refuses to run unless `GOOGLE_CALENDAR_ID` is the calendar called "Family".
   - **Todoist:** every open task in Home, Kids, Admin and Shopping. The projects, the Proposed label and any filters stay.
   - **State:** the activity log and heartbeat are emptied. Board state loses claims, notes, Seen marks and undo records, and keeps `sessions`, `lastUsedStep`, `failures` and `adminGrants`, so the Elo stays paired and signed in. The rules Doc's cached copy isn't touched.
   - **Email:** how many Family Inbox messages from `--since` (default 28 days ago, the most the job can re-read) would be read again. That's about one Claude request each, so this is the cost. No email is deleted or moved. Note the `lookbackDays` it gives for step 4.

   Then do it. It asks you to type the total back before changing anything:

   ```bash
   npm run reset-test-data -- --apply
   ```

   Use `--only calendar|todoist|state|email` (repeatable) for one part, and `--since YYYY-MM-DD` for a shorter email window.

3. **Import the calendar again.** Do the final `.ics` export from iCloud and import it into Family ([Final calendar import](#final-calendar-import)). Then fix its text:

   ```bash
   npm run fix-calendar-text              # dry run
   npm run fix-calendar-text -- --apply
   ```

4. **Resume the schedulers**:

   ```bash
   gcloud scheduler jobs resume family-board-email --location REGION --project PROJECT
   gcloud scheduler jobs resume family-board-heartbeat --location REGION --project PROJECT
   ```

5. **Re-read the emails with one wider run.** The hourly job only looks at the last 7 days. Trigger it by hand with the `lookbackDays` from step 2 (at most 28), signed as the scheduler's account. Never put `lookbackDays` on the scheduler itself.

   Once: let your account sign as the scheduler's account.

   ```bash
   gcloud iam service-accounts add-iam-policy-binding \
     family-board-scheduler@PROJECT.iam.gserviceaccount.com \
     --member="user:YOU@…" --role="roles/iam.serviceAccountTokenCreator" --project PROJECT
   ```

   Then run it:

   ```bash
   TOKEN=$(gcloud auth print-identity-token \
     --impersonate-service-account=family-board-scheduler@PROJECT.iam.gserviceaccount.com \
     --audiences="https://SERVICE-URL" --include-email)
   curl -sS -X POST --max-time 300 -H "Authorization: Bearer $TOKEN" \
     "https://SERVICE-URL/jobs/email?lookbackDays=28"
   ```

   It answers with the run's counts. A run reads at most `EMAIL_MAX_PER_RUN` emails (10 by default) and stops starting new ones after 3 minutes, so if `skipped` isn't 0, run the `curl` again (get a new `TOKEN` after an hour) until it is. An email that has been read is never read again by a later run, however wide, so repeating is safe. The wider window only changes which emails are fetched, not what the job may do with them.

   Then check the Inbox on the board, the Family calendar and Todoist for duplicates. Afterwards (optional), remove the role you added above.

6. **By hand:** clear any test entries from the Corrections section of the "Family Board rules" Doc.
