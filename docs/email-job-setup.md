# Email job: one-off setup

The email job reads new mail in the Family Inbox labels every hour and adds Proposed tasks and events. It needs these steps done once, by hand, in the Google Workspace admin console and the Google Cloud console. There are no key files anywhere: the service signs what it needs with its own identity.

In the commands below, replace `PROJECT` with the Cloud project ID and `REGION` with the Cloud Run region. `family-board-runner` is the account the Cloud Run service runs as.

## 1. Let the service read Gmail (read-only)

1. In the Cloud console, open **IAM & Admin → Service accounts → family-board-runner** and copy its **Unique ID** (a long number; this is the "client ID").
2. In the Workspace **Admin console**, go to **Security → Access and data control → API controls → Domain-wide delegation → Add new**.
3. Client ID: the unique ID from step 1. OAuth scopes: only
   ```
   https://www.googleapis.com/auth/gmail.readonly
   ```
4. Save.

This lets family-board-runner read the mail of any user in the Workspace domain, though the service only ever asks for the account in `GMAIL_USER`. It can't send, change, label or delete mail: Google refuses anything beyond reading for this scope.

## 2. Let the service sign its own tokens

Domain-wide delegation needs a signed JWT. Instead of a key file, the service asks Google to sign it, which needs:

```bash
gcloud services enable iamcredentials.googleapis.com gmail.googleapis.com --project PROJECT

gcloud iam service-accounts add-iam-policy-binding \
  family-board-runner@PROJECT.iam.gserviceaccount.com \
  --member="serviceAccount:family-board-runner@PROJECT.iam.gserviceaccount.com" \
  --role="roles/iam.serviceAccountTokenCreator" \
  --project PROJECT
```

This grant is on the service account itself only, not the whole project.

## 3. A bucket for the job's memory

The job records which emails it has done in one small JSON file (`state/email-processed.json`). Create a private bucket in London and give the service access to that bucket only:

```bash
gcloud storage buckets create gs://BUCKET \
  --location=europe-west2 \
  --uniform-bucket-level-access \
  --public-access-prevention \
  --project PROJECT

gcloud storage buckets add-iam-policy-binding gs://BUCKET \
  --member="serviceAccount:family-board-runner@PROJECT.iam.gserviceaccount.com" \
  --role="roles/storage.objectUser"
```

Set `STATE_BUCKET=BUCKET` (the name, without `gs://`).

The same bucket keeps shared PDFs and pictures under `shared/` (#199), so the board can show the original. A lifecycle rule deletes each one 90 days after the last date on the board from it (its Custom-Time). Nothing else in the bucket has a Custom-Time, so the rule touches only those files, and `matchesPrefix` makes sure. Add it once:

```bash
cat > /tmp/lifecycle.json <<'JSON'
{"rule": [{"action": {"type": "Delete"}, "condition": {"daysSinceCustomTime": 90, "matchesPrefix": ["shared/"]}}]}
JSON
gcloud storage buckets describe gs://BUCKET --format="default(lifecycle_config)"
gcloud storage buckets update gs://BUCKET --lifecycle-file=/tmp/lifecycle.json
```

`update` replaces any lifecycle rules the bucket already has, so check `describe` first: it should show none. Without the rule, shared files are kept for ever.

## 4. The hourly trigger

Make a service account for Cloud Scheduler that can call the service, then the job:

```bash
gcloud iam service-accounts create family-board-scheduler --project PROJECT

gcloud run services add-iam-policy-binding family-board \
  --member="serviceAccount:family-board-scheduler@PROJECT.iam.gserviceaccount.com" \
  --role="roles/run.invoker" \
  --region REGION --project PROJECT

gcloud scheduler jobs create http family-board-email \
  --schedule="0 0,7-23 * * *" \
  --time-zone="Europe/London" \
  --uri="https://SERVICE-URL/jobs/email" \
  --http-method=POST \
  --oidc-service-account-email="family-board-scheduler@PROJECT.iam.gserviceaccount.com" \
  --oidc-token-audience="https://SERVICE-URL" \
  --attempt-deadline=300s \
  --location REGION --project PROJECT
```

- `0 0,7-23 * * *` runs on the hour from 07:00 to midnight (00:00), London time. Nothing runs from 01:00 to 06:00; mail that arrives then is read at 07:00. To change a job that already exists, use `gcloud scheduler jobs update http family-board-email --schedule="0 0,7-23 * * *" --time-zone="Europe/London" --location REGION --project PROJECT`.
- `--attempt-deadline=300s` matters. The default is 3 minutes, and a run can take up to 4: it stops starting new emails after 3 minutes and finishes by 4.
- The service allows unauthenticated traffic (Alexa and the Shortcut need it), so the job route checks the token itself: it must be signed by Google, for audience `JOB_AUDIENCE`, and issued to `SCHEDULER_SA_EMAIL`.

### The quiet-job check

Every successful run records when it finished (`state/heartbeat.json` in the same bucket). A second, half-hourly job checks it, and logs an ERROR `email.job_quiet` (which the error alert emails) if there's been no successful run for 3 hours between 09:00 and midnight. It logs once per quiet spell, not every half hour.

```bash
gcloud scheduler jobs create http family-board-heartbeat \
  --schedule="*/30 9-23 * * *" \
  --time-zone="Europe/London" \
  --uri="https://SERVICE-URL/jobs/heartbeat" \
  --http-method=POST \
  --oidc-service-account-email="family-board-scheduler@PROJECT.iam.gserviceaccount.com" \
  --oidc-token-audience="https://SERVICE-URL" \
  --location REGION --project PROJECT
```

It uses the same scheduler account and token check as the email job, so there's nothing else to set up.

## 5. Settings

Set these on the Cloud Run service (none are secrets):

| Setting | Value |
|---|---|
| `GMAIL_USER` | the Workspace address whose mail is read |
| `GMAIL_LABELS` | `["Family Inbox","Family Inbox/School - Oakfield"]` |
| `STATE_BUCKET` | the bucket from step 3 |
| `JOB_AUDIENCE` | `https://SERVICE-URL`, exactly as in `--oidc-token-audience` |
| `SCHEDULER_SA_EMAIL` | `family-board-scheduler@PROJECT.iam.gserviceaccount.com` |

`ANTHROPIC_API_KEY` and `TODOIST_API_TOKEN` are shared with voice capture. Optional: `EMAIL_CLAUDE_MODEL` (default `claude-sonnet-5-5`), `EMAIL_CLAUDE_TIMEOUT_MS` (default 60000), `EMAIL_MAX_PER_RUN` (default 10).

## Checking it works

- **Cloud Scheduler → family-board-email → Force run**, then look in Cloud Run's logs for `email.run_done`, which has the counts.
- `jobs.unauthorized` with a reason means the token was refused: `wrong-email` and `invalid-token` usually mean `SCHEDULER_SA_EMAIL` or `JOB_AUDIENCE` don't match the scheduler job.
- `gmail.request_failed` with status 401 or 403 on the first run usually means step 1 or 2 isn't done yet, or hasn't taken effect (delegation can take a few minutes).
- "Gmail labels not found" means `GMAIL_LABELS` doesn't exactly match the label names in Gmail, including capitals and the `/` for nested labels.
- Trusted senders are read from the settings Sheet's **Trusted senders** tab (see [`settings-sheet.md`](settings-sheet.md)): a full address, or a bare domain (for example `school.example.sch.uk`) to trust everyone at it. Without a settings Sheet, or with one that has no such tab, they're read from the rules Doc as before. Mail from anyone else is still read, but its items say "Sender isn't on the trusted list".
- `claude.failed` with `reason: "api"` means the Claude API refused the request. It also logs `errorType` (for example `invalid_request_error`), `errorCode` if there is one, and `requestId`, which Anthropic support can look up. `schema: true` means the refusal was about the tool schema (see `test/claudeLimits.test.ts`). The API's message itself is never logged, because it can repeat what was sent.

## Retrying an email the job gave up on

After three failed tries, the job marks an email done and adds a "Sort out: email from …" task in Admin. Once the cause is fixed and deployed, you can have the job read it again at its next hourly run. That works as long as the email is still under 7 days old, because Gmail search only looks back a week.

1. Open the "Sort out" task and copy the ID after **Gmail message** in its description, for example `18c2f0a1b2c3d4e5`.
2. In the Cloud console, open **Cloud Shell** (it's already signed in as you) and run:

   ```bash
   git clone https://github.com/YOUR-ACCOUNT/family_board   # your fork
   cd family_board
   npm ci
   STATE_BUCKET=BUCKET npm run email-retry -- 18c2f0a1b2c3d4e5
   ```

   Use the bucket name from step 3, which is `STATE_BUCKET` on the Cloud Run service. You can give several IDs at once. If it says it couldn't get credentials, run `gcloud auth application-default login` once and try again.

   Without cloning, the same edit can be made by hand in Cloud Shell. It downloads the file, removes the ID from both lists, and uploads it only if no run has saved in between; if the upload is refused, start again:

   ```bash
   ID=18c2f0a1b2c3d4e5
   GEN=$(gcloud storage objects describe gs://BUCKET/state/email-processed.json --format='value(generation)')
   gcloud storage cp gs://BUCKET/state/email-processed.json state.json
   jq --arg id "$ID" 'del(.processed[$id], .failures[$id])' state.json > state-new.json
   gcloud storage cp state-new.json gs://BUCKET/state/email-processed.json --if-generation-match="$GEN"
   ```
3. It prints `… will be read again at the next run.` It only edits `state/email-processed.json`: the email is taken out of the done list and its failure count goes back to zero. It doesn't touch Gmail, Todoist or the calendar.
4. Wait for the next run, or use **Force run**. Then check the logs for `claude.extracted` and `email.processed`. Both log lines give the message only as a short hash (`msg`), never its ID.
5. Tick off the "Sort out" task by hand.

Reading an email again doesn't duplicate anything. Items Family Board already added are listed to Claude with an instruction not to propose them again, even reworded, and anything with the same title and date is skipped in code.
