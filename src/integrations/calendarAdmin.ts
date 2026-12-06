import { z } from "zod";
import type { GetAccessToken } from "./google.js";
import { retryAfterMs, sleep as defaultSleep, type Sleep } from "./retry.js";

/**
 * Direct access to the Family calendar's events, for the one-off scripts
 * run by hand: `npm run fix-calendar-text` and, for a clean run
 * before go-live, `npm run reset-test-data` (which deletes events).
 *
 * This is deliberately separate from `CalendarStore`: it can change events
 * a person created (only their title, description and location text), so
 * the service's automated jobs must never be given it. `patchText` sends
 * only the fields it's given: no times, attendees, reminders, colours or
 * Family Board marker, and it never notifies guests.
 */

const API = "https://www.googleapis.com/calendar/v3";

const RawEventSchema = z.object({
  id: z.string(),
  status: z.string().optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  location: z.string().optional(),
  start: z
    .object({ date: z.string().optional(), dateTime: z.string().optional(), timeZone: z.string().optional() })
    .optional(),
  /** Present on the master event of a repeating series. */
  recurrence: z.array(z.string()).optional(),
  /** Present on a changed instance of a series (an "exception"). */
  recurringEventId: z.string().optional(),
});
export type RawEvent = z.infer<typeof RawEventSchema>;

const PageSchema = z.object({
  /** The calendar's own name. */
  summary: z.string().optional(),
  items: z.array(RawEventSchema).default([]),
  nextPageToken: z.string().optional(),
});

/** The text fields the script may change. */
export interface TextFields {
  summary?: string;
  description?: string;
  location?: string;
}

export interface CalendarAdmin {
  /** Every event, past and future, with repeating series as one master event each (singleEvents=false). */
  listAll(): Promise<RawEvent[]>;
  /** Changes only the given text fields of one event. */
  patchText(id: string, fields: TextFields): Promise<void>;
}

export class CalendarAdminError extends Error {
  override name = "CalendarAdminError";
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

export interface GoogleCalendarAdminOptions {
  calendarId: string;
  getAccessToken: GetAccessToken;
  fetch?: typeof fetch;
  sleep?: Sleep;
  /** Waits before each retry of a rate-limited or failed request. */
  retryDelaysMs?: number[];
}

const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);

export class GoogleCalendarAdmin implements CalendarAdmin {
  private readonly fetch: typeof fetch;
  private readonly sleep: Sleep;
  private readonly delays: number[];

  constructor(private readonly options: GoogleCalendarAdminOptions) {
    this.fetch = options.fetch ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.delays = options.retryDelaysMs ?? [1000, 2000, 4000, 8000];
  }

  async listAll(): Promise<RawEvent[]> {
    const events: RawEvent[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ singleEvents: "false", showDeleted: "false", maxResults: "2500" });
      if (pageToken) params.set("pageToken", pageToken);
      const page = PageSchema.parse(await this.request("GET", `/events?${params}`));
      events.push(...page.items.filter((e) => e.status !== "cancelled"));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return events;
  }

  /** The calendar's name, read from an events list (the events scope can't read calendar settings). */
  async calendarName(): Promise<string | null> {
    const page = PageSchema.parse(await this.request("GET", "/events?maxResults=1"));
    return page.summary ?? null;
  }

  /** Deletes one event (a series' master deletes the whole series). Already gone counts as done. Never notifies guests. */
  async deleteEvent(id: string): Promise<void> {
    try {
      await this.request("DELETE", `/events/${encodeURIComponent(id)}?sendUpdates=none`);
    } catch (err) {
      if (err instanceof CalendarAdminError && (err.status === 404 || err.status === 410)) return;
      throw err;
    }
  }

  async patchText(id: string, fields: TextFields): Promise<void> {
    const body: TextFields = {};
    if (fields.summary !== undefined) body.summary = fields.summary;
    if (fields.description !== undefined) body.description = fields.description;
    if (fields.location !== undefined) body.location = fields.location;
    if (Object.keys(body).length === 0) return;
    await this.request("PATCH", `/events/${encodeURIComponent(id)}?sendUpdates=none`, body);
  }

  /** Retries rate limits (429, or 403 with a rate-limit reason) and 5xx; all three calls are safe to repeat. */
  private async request(method: "GET" | "PATCH" | "DELETE", path: string, body?: TextFields): Promise<unknown> {
    const url = `${API}/calendars/${encodeURIComponent(this.options.calendarId)}${path}`;
    for (let attempt = 0; ; attempt++) {
      const token = await this.options.getAccessToken();
      let res: Response;
      try {
        res = await this.fetch(url, {
          method,
          headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch {
        if (attempt < this.delays.length) {
          await this.sleep(this.delays[attempt]!);
          continue;
        }
        throw new CalendarAdminError(`${method} failed: network error`);
      }
      if (res.ok) {
        const text = await res.text();
        return text ? (JSON.parse(text) as unknown) : null;
      }
      const reason = await errorReason(res);
      const retryable = res.status === 429 || res.status >= 500 || (res.status === 403 && RATE_LIMIT_REASONS.has(reason ?? ""));
      if (retryable && attempt < this.delays.length) {
        await this.sleep(retryAfterMs(res.headers.get("Retry-After")) ?? this.delays[attempt]!);
        continue;
      }
      throw new CalendarAdminError(`${method} returned ${res.status}${reason ? ` (${reason})` : ""}`, res.status);
    }
  }
}

/** Google's error reason (e.g. rateLimitExceeded), and nothing else from the body. */
async function errorReason(res: Response): Promise<string | null> {
  try {
    const parsed = z
      .object({ error: z.object({ errors: z.array(z.object({ reason: z.string().optional() })).optional() }) })
      .safeParse(await res.json());
    const reason = parsed.success ? parsed.data.error.errors?.[0]?.reason : undefined;
    return reason && /^[A-Za-z]+$/.test(reason) ? reason : null;
  } catch {
    return null;
  }
}
