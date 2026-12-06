# Alexa: finishing slow captures in the background (one-off setup)

Alexa gives the skill 8 seconds. When Claude hasn't answered a request within 3.5 seconds (calendar requests often take 4 to 6), the capture is handed to a Cloud Tasks queue and finished in the background, and Alexa asks "I'll add swimming on Saturday to the calendar, OK?" meanwhile (#143). Without this setup, a slow request is saved to Needs sorting, as before.

It reuses the email job's scheduler service account and `JOB_AUDIENCE` (see [email-job-setup.md](email-job-setup.md)), and the same `STATE_BUCKET`.

```bash
PROJECT=your-project-id   # your Cloud project's ID
REGION=europe-west2
RUNNER=family-board-runner@$PROJECT.iam.gserviceaccount.com
SCHEDULER=family-board-scheduler@$PROJECT.iam.gserviceaccount.com

gcloud services enable cloudtasks.googleapis.com --project $PROJECT

# A few quick retries only: a repeat delivery does nothing once the job has started.
gcloud tasks queues create alexa-capture \
  --location $REGION --project $PROJECT \
  --max-attempts=3 --min-backoff=2s --max-backoff=10s --max-concurrent-dispatches=5

# The service may add tasks to the queue...
gcloud tasks queues add-iam-policy-binding alexa-capture \
  --location $REGION --project $PROJECT \
  --member="serviceAccount:$RUNNER" --role="roles/cloudtasks.enqueuer"

# ...signed as the scheduler's account, which can already call the service.
gcloud iam service-accounts add-iam-policy-binding $SCHEDULER --project $PROJECT \
  --member="serviceAccount:$RUNNER" --role="roles/iam.serviceAccountUser"

gcloud run services update family-board --region $REGION --project $PROJECT \
  --update-env-vars CAPTURE_QUEUE=projects/$PROJECT/locations/$REGION/queues/alexa-capture
```

Cloud Tasks' free tier (a million operations a month) covers this many times over.

## Checking it works

Ask Alexa for something on the calendar. In the logs:

- `capture.done` with `handedOff: true` and `quickCheck` (how many things it heard), then
- `capture_later.done` with `status: "done"` a few seconds later, from `/jobs/capture`.

`capture_later.not_configured` at startup names any setting that's missing. `capture.hand_off_failed` means a task couldn't be queued; the words are then in Needs sorting and Alexa says it ran out of time.
