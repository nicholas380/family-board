import { withTimeout } from "../abort.js";
import type { GetAccessToken } from "./google.js";
import type { CaptureQueue, LaterCaptureJob } from "./types.js";

/**
 * Queues an Alexa capture to finish in the background (#143), with Cloud
 * Tasks. The task POSTs the job to /jobs/capture on this service, with an
 * OIDC token for the scheduler's service account, which the route checks
 * just as it does for Cloud Scheduler's calls.
 *
 * The runtime service account needs Cloud Tasks Enqueuer on the queue, and
 * Service Account User on the scheduler's account (to sign as it). The
 * queue's retry settings decide whether a failed delivery is tried again;
 * the job itself only ever runs once per capture (see capture/later.ts).
 */

const API = "https://cloudtasks.googleapis.com/v2";
/** Queueing has to fit in what's left of Alexa's time. */
const ENQUEUE_TIMEOUT_MS = 1500;

export interface CloudTasksQueueOptions {
  /** projects/<project>/locations/<region>/queues/<queue> */
  queue: string;
  /** The service's own URL (JOB_AUDIENCE); the task calls <url>/jobs/capture. */
  serviceUrl: string;
  /** The account the task's OIDC token is for (SCHEDULER_SA_EMAIL). */
  serviceAccountEmail: string;
  getAccessToken: GetAccessToken;
  fetch?: typeof fetch;
}

export class CloudTasksQueue implements CaptureQueue {
  private readonly fetch: typeof fetch;

  constructor(private readonly options: CloudTasksQueueOptions) {
    this.fetch = options.fetch ?? fetch;
  }

  async enqueue(job: LaterCaptureJob, options: { signal?: AbortSignal } = {}): Promise<void> {
    const { queue, serviceUrl, serviceAccountEmail } = this.options;
    const body = {
      task: {
        httpRequest: {
          url: `${serviceUrl.replace(/\/+$/, "")}/jobs/capture`,
          httpMethod: "POST",
          headers: { "Content-Type": "application/json" },
          body: Buffer.from(JSON.stringify(job)).toString("base64"),
          oidcToken: { serviceAccountEmail, audience: serviceUrl },
        },
        // The job's own budget is 20 s for Alexa and 90 s for ChatGPT (#183); this leaves room for a cold start.
        dispatchDeadline: "150s",
      },
    };
    const res = await this.fetch(`${API}/${queue}/tasks`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await this.options.getAccessToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: withTimeout(options.signal, ENQUEUE_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw Object.assign(new Error(`Cloud Tasks returned ${res.status}`), { name: "CloudTasksError", status: res.status });
    }
  }
}
