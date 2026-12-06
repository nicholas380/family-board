# Setting up a board for a new family

This guide covers setting up Family Board from nothing, in order: the accounts, Google Cloud, the family's own files, the wall screen, and then each optional part. It puts the existing setup docs in one order and links to them for detail. Each step names the doc it comes from.

> **This guide hasn't been followed from scratch yet.** It was put together from the docs for a board that was built up one piece at a time. Expect a gap or two, and if you find one, fix this page.

Placeholders used throughout:

| Placeholder | What it is |
|---|---|
| `<your-project-id>` | The Google Cloud project's ID |
| `<region>` | The Cloud Run region, for example `europe-west2` |
| `<bucket>` | The private state bucket's name, without `gs://` |
| `<service-url>` | The Cloud Run service's URL, `https://…run.app` |
| `<runner>` | `family-board-runner@<your-project-id>.iam.gserviceaccount.com`, the account the service runs as |
| `<scheduler>` | `family-board-scheduler@<your-project-id>.iam.gserviceaccount.com`, the account Cloud Scheduler and Cloud Tasks sign as |

## What it needs

| Part | Needs | Required? |
|---|---|---|
| The service | A Google Cloud project with billing, a Todoist account, a Google Calendar, an Anthropic API key | Yes |
| The family's rules and settings | A Google account with Drive, for the rules Doc and the settings Sheet | Yes |
| The wall board | Any screen with a browser (it's built for Chrome 138), and an authenticator app on a phone | Yes, it's how people see and check things |
| Siri and Share | iPhones with the Shortcuts app | Optional |
| Alexa | An Amazon account with Echos | Optional |
| The email job | **Google Workspace** (domain-wide delegation doesn't work with a plain Gmail account) | Optional |
| ChatGPT or Claude | A ChatGPT or Claude (Pro or Max) account | Optional |
| The board's mic | The Cloud Speech-to-Text API | Optional |

The code is built and tested for one time zone, Europe/London (`TIMEZONE`). Another zone should work, but nobody has tried it.

## Part 1: Accounts

### 1. Todoist

*From: `src/integrations/types.ts`, `src/integrations/todoist.ts`.*

1. Make four projects named exactly **Home**, **Kids**, **Admin** and **Shopping** (capitals don't matter). The service won't start writing tasks until it finds all four.
2. Make a label named **Proposed**. Items the family has to confirm carry it. Without it, the service logs `todoist.label_missing`.
3. Copy the API token (Todoist → Settings → Integrations → Developer). It goes in Secret Manager in step 7.

Share the projects with the other adults in Todoist if they'll use the Todoist app too. The service uses one account's token for everything.

### 2. Google Calendar

*From: `.env.example`, `README.md` (Deployment).*

Make a calendar for the family (or use an existing one) and copy its **Calendar ID** (the calendar's Settings → Integrate calendar). It's shared with the service in step 10.

### 3. Anthropic

Make an API key in the Anthropic Console. It goes in Secret Manager in step 7. The default models are set in `src/config.ts` (`CLAUDE_MODEL`, `EMAIL_CLAUDE_MODEL`); check they're still current.

### 4. The family's rules Doc and settings Sheet

*From: [`rules-doc-template.md`](rules-doc-template.md), [`settings-sheet.md`](settings-sheet.md), [`house-drawing.md`](house-drawing.md).*

These live in the family's own Drive, not in the code.

1. **The rules Doc.** Make a Google Doc called "Family Board rules" and copy [`rules-doc-template.md`](rules-doc-template.md) into it, then write it for this family: people, schools, notes about who emails, lead times. Claude reads it on every run. Copy its ID (the long part of its link, between `/d/` and `/edit`).
2. **The settings Sheet.** Make it with `npm run make-settings-sheet -- --project <your-project-id>`, or by hand, as [`settings-sheet.md`](settings-sheet.md) describes, then fill it in (the board's look, times, people's colours and birthdays, and the senders the email job trusts). The script needs the Sheets API turned on (step 5), so make the project first if you use it. Copy its ID. The **People** tab's names are the ones the board offers in "Who's it about?", so write them as the rules Doc does.
3. **A house drawing (optional).** The board shows a generic house by default. For the family's own, see [`house-drawing.md`](house-drawing.md).

## Part 2: Google Cloud

### 5. The project and its APIs

*From: [`email-job-setup.md`](email-job-setup.md), [`alexa-background-setup.md`](alexa-background-setup.md), [`board-setup.md`](board-setup.md), and the Google APIs the code calls.*

Make a project with billing. A separate project for each family keeps each family's data, keys and bills apart. Then turn on the APIs:

```bash
gcloud config set project <your-project-id>

# Always needed
gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com \
  storage.googleapis.com calendar-json.googleapis.com \
  docs.googleapis.com sheets.googleapis.com drive.googleapis.com \
  iamcredentials.googleapis.com

# Only for the parts you use
gcloud services enable gmail.googleapis.com cloudscheduler.googleapis.com   # the email job
gcloud services enable cloudtasks.googleapis.com                            # Alexa's background captures
gcloud services enable speech.googleapis.com                                # the board's mic
```

### 6. The service account

*From: `README.md` (Deployment), [`email-job-setup.md`](email-job-setup.md).*

The service calls Google as its own account, with no key files.

```bash
gcloud iam service-accounts create family-board-runner
```

It needs no project-wide roles. Each thing it uses is shared with it on its own: the bucket (step 8), the secrets (step 7), and the Doc, Sheet and calendar (step 10).

### 7. Secrets

*From: `README.md` (Deployment), [`board-setup.md`](board-setup.md) step 2, [`shortcut/README.md`](../shortcut/README.md).*

Four settings are secrets, kept in Secret Manager:

| Secret | Where it comes from |
|---|---|
| `ANTHROPIC_API_KEY` | Step 3 |
| `TODOIST_API_TOKEN` | Step 1 |
| `BOARD_TOTP_SECRET` | `npm run make-totp`. See [`board-setup.md`](board-setup.md) steps 1 to 3: scan the QR code into the authenticator app at the same time, because the secret isn't saved anywhere else. |
| `VOICE_TOKENS` | `npm run make-token -- <name>`, once per person with a phone. See [`shortcut/README.md`](../shortcut/README.md). Only hashes go in the secret, as JSON: `{"Sam":"<hash>","Alex":"<hash>"}`. Its names are also the names on the ChatGPT and Claude sign-in page. |

For each one:

```bash
printf '%s' '<value>' | gcloud secrets create <SECRET_NAME> --data-file=-
gcloud secrets add-iam-policy-binding <SECRET_NAME> \
  --member="serviceAccount:<runner>" --role="roles/secretmanager.secretAccessor"
```

Never put a secret in `.env.example`, in a commit or in the rules Doc.

### 8. The state bucket

*From: [`email-job-setup.md`](email-job-setup.md) step 3.*

The board's sessions, the activity log, the email job's memory, the last good copies of the rules Doc and settings Sheet, and shared files all live in one private bucket. Make it in your region and give the service access to that bucket only:

```bash
gcloud storage buckets create gs://<bucket> --location=<region> \
  --uniform-bucket-level-access --public-access-prevention

gcloud storage buckets add-iam-policy-binding gs://<bucket> \
  --member="serviceAccount:<runner>" --role="roles/storage.objectUser"
```

Then add the lifecycle rule that deletes shared files 90 days after their last date, as [`email-job-setup.md`](email-job-setup.md) step 3 shows. Without it, shared files are kept for ever.

### 9. Deploy to Cloud Run

*From: `README.md` (Deployment), the `Dockerfile`, and the settings of a running service.*

The service is built from the `Dockerfile`. The simplest set-up is a fork on GitHub, deployed on every push to `main`: in the Cloud console, **Cloud Run → Deploy container → Service → Continuously deploy from a repository**, connect the fork, choose branch `^main$` and **Dockerfile** as the build type. That makes a Cloud Build trigger that builds the image, pushes it to Artifact Registry and updates the service.

Settings for the service:

| Setting | Value |
|---|---|
| Service name | `family-board` (the other docs' commands use this name) |
| Region | `<region>` |
| Service account | `<runner>` |
| Authentication | **Allow public access** (Alexa, the Shortcuts and the board call it directly; each route checks its own sign-in). From the command line, that's `--no-invoker-iam-check`. |
| Memory and CPU | 512 MiB, 1 CPU, with startup CPU boost |
| Request timeout | 300 seconds (the email job can take up to 4 minutes) |
| Secrets as variables | The four secrets from step 7, under the same names |

Environment variables (every one is described in [`.env.example`](../.env.example)):

| Variable | Value |
|---|---|
| `RULES_DOC_ID` | The rules Doc's ID (step 4) |
| `SETTINGS_SHEET_ID` | The settings Sheet's ID (step 4) |
| `GOOGLE_CALENDAR_ID` | The calendar's ID (step 2) |
| `STATE_BUCKET` | `<bucket>` |
| `TIMEZONE` | `Europe/London`, unless you've checked another zone works |
| `PUBLIC_URL` | `<service-url>`, once you know it (it's needed by the ChatGPT and Claude sign-in when the email job isn't set up) |

The rest belong to the optional parts below.

If a setting is missing, the service still starts: `/health` works, `/board` says "Not set up yet" until `BOARD_TOTP_SECRET`, `STATE_BUCKET` and `TODOIST_API_TOKEN` are set, and the other routes each answer 503 "Not configured" until their own settings are there.

### 10. Share the family's files with the service account

*From: `README.md` (Deployment), [`settings-sheet.md`](settings-sheet.md).*

Share each one with `<runner>`, one file at a time, rather than a whole folder:

| What | Access | Until it's shared |
|---|---|---|
| The calendar (its Settings → Share with specific people) | **Make changes to events** | Events are saved as "Sort out" tasks in Admin instead, and the logs say `calendar.no_access` |
| The rules Doc | Viewer | Claude works with no family rules, and the logs say `rules.unavailable_no_copy` |
| The settings Sheet | Viewer | The board uses its default look, and `/board/screen` says why |
| The house drawing, if any | Viewer | The board shows the default house |

### 11. Check the service

1. Open `<service-url>/health`. It should answer.
2. In Cloud Run's logs, look for `todoist.ready` with `labelFound: true`.
3. Set up the wall board (step 12) and open `/board/screen` on it. Its **Settings** section says where the settings came from and anything that fell back to a default.

## Part 3: The wall board

### 12. Pair a screen

*From: [`board-setup.md`](board-setup.md).*

Open `<service-url>/board` on the screen and type the code from the authenticator app. [`board-setup.md`](board-setup.md) covers pairing, revoking screens, and the log-based alerts for new screens and lockouts. Set up those alerts.

**The board is built for Chrome 138** (`target: chrome138` in the islands build, see `CLAUDE.md`), the browser on the screen it was made for: an Elo I-Series 3.0 on Android 8.1, running Fully Kiosk Browser. Any newer browser is fine. On an older one, the board falls back to its plain forms, and `/board/screen` shows the browser's version. For a kiosk screen, Fully Kiosk Browser on Android works; turn on its microphone access if you'll use the mic (step 18).

## Part 4: Optional parts

Each one can be added later, in any order.

### 13. Siri and the Share menu (iPhone)

*From: [`shortcut/README.md`](../shortcut/README.md).*

**Needs:** `VOICE_TOKENS` (step 7), one token per phone.

Build the two Shortcuts by hand on each phone, as [`shortcut/README.md`](../shortcut/README.md) describes, using `<service-url>/voice` and `<service-url>/share`.

### 14. Alexa

*From: [`alexa/README.md`](../alexa/README.md).*

**Needs:** an Amazon developer account (the same Amazon account as the Echos), and `ALEXA_SKILL_ID`.

Make a private skill from [`alexa/interaction-model.json`](../alexa/interaction-model.json) with the endpoint `<service-url>/alexa`, as [`alexa/README.md`](../alexa/README.md) describes, and set `ALEXA_SKILL_ID` on the service.

### 15. Alexa's background captures

*From: [`alexa-background-setup.md`](alexa-background-setup.md).*

**Needs:** Alexa (step 14), and the scheduler account and `JOB_AUDIENCE` from the email job (step 16, parts 4 and 5). Without the email job, still make the scheduler account (the first two commands of [`email-job-setup.md`](email-job-setup.md) step 4) and set `JOB_AUDIENCE` and `SCHEDULER_SA_EMAIL`.

Without this, a slow Alexa request is saved to "Sort out" in Admin. With it, it's finished in the background. Follow [`alexa-background-setup.md`](alexa-background-setup.md), putting your own project and region in its first lines, then set `CAPTURE_QUEUE`.

### 16. The email job

*From: [`email-job-setup.md`](email-job-setup.md).*

**Needs:** Google Workspace, with an admin who can set up domain-wide delegation. A plain Gmail account can't do this.

The job reads mail under chosen Gmail labels every hour, read-only. Before starting:

1. In Gmail, make the labels (for example `Family Inbox`, and `Family Inbox/School` nested under it) and filters that put the family's mail in them.
2. Add the senders to trust to the settings Sheet's **Trusted senders** tab, one per row: a full address, or a bare domain (no `@`) to trust everyone at it. Notes about who each sender's emails are about go in the rules Doc's **Senders** section. `/board/screen` lists any row it couldn't use.

Then follow [`email-job-setup.md`](email-job-setup.md) steps 1 to 5: domain-wide delegation for `gmail.readonly`, letting the service sign its own tokens, the hourly trigger and the quiet-job check, and the settings `GMAIL_USER`, `GMAIL_LABELS`, `JOB_AUDIENCE` and `SCHEDULER_SA_EMAIL`. Step 3 (the bucket) is already done (step 8 here). Set up the error alert too, so `email.job_quiet` reaches someone.

### 17. ChatGPT or Claude

*From: [`chatgpt-plugin.md`](chatgpt-plugin.md).*

**Needs:** the wall board (step 12, for the authenticator code), `VOICE_TOKENS` (its names are the people who can sign in), and `PUBLIC_URL` or `JOB_AUDIENCE`.

Follow [`chatgpt-plugin.md`](chatgpt-plugin.md). Use the Server URL that `<service-url>/.well-known/oauth-protected-resource` names, exactly.

### 18. The board's mic

*From: [`board-setup.md`](board-setup.md) step 6.*

**Needs:** the Cloud Speech-to-Text API (step 5), and microphone access in the kiosk browser.

Follow [`board-setup.md`](board-setup.md) step 6. Leave Speech-to-Text's data logging off.

## Part 5: Running it

- **Alerts.** Make log-based alerts for `board.screen_paired`, `board.locked` and errors (see [`board-setup.md`](board-setup.md), "Checking it works"), sent to someone who'll read them.
- **The family changes their own rules.** Names, schools, notes about senders, lead times and corrections go in the rules Doc; the board's look and the trusted senders go in the settings Sheet. Neither needs a deploy. Rules are read on every run; settings show within 5 minutes.
- **Costs.** Cloud Run, the bucket, Cloud Scheduler and Cloud Tasks stay at or near their free tiers for one household. The Anthropic API is the main cost, and depends on how much mail and capture there is.
