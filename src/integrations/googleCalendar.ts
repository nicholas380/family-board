import { z } from "zod";
import type { IsoDate, ProposedEvent } from "../domain/types.js";
import { abortable, withTimeout } from "../abort.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";
import { addDays, daysBetween, localNow } from "../time.js";
import {
  type AttemptFailure,
  isRetryableStatus,
  type RetryPolicy,
  retryAfterMs,
  type Sleep,
  withReadRetries,
} from "./retry.js";
import type { GetAccessToken } from "./google.js";
import {
  build,
  hasHtml,
  parse,
  readableText,
  withDetails,
  withoutCheck,
  withoutUntrustedLine,
  type EventDescription,
} from "./eventDescription.js";
import { CREATED_BY_MARKER, type BoardEventEdit, type CalendarStore, type StoredEvent } from "./types.js";

/**
 * Events in the Google Family calendar, through the Calendar API (v3).
 * Authenticates as the Cloud Run service account, so the calendar must be
 * shared with that account ("Make changes to events") before writes work.
 */

const API = "https://www.googleapis.com/calendar/v3";
const REQUEST_TIMEOUT_MS = 3000;

/** Stored in the event's private extended properties, alongside the marker text. */
const PROP_CREATED_BY = "createdBy";
const PROP_PROPOSED = "proposed";
/** On a linked event (a later pick-up): the main event's ID, so it moves and is cancelled with it. */
const PROP_PARENT = "familyBoardParent";
const CREATED_BY_VALUE = "family-board";

const EventTimeSchema = z.object({
  date: z.string().nullish(),
  dateTime: z.string().nullish(),
});
const ApiEventSchema = z.object({
  id: z.string(),
  status: z.string().optional(),
  /** Set on one occurrence of a repeating event. */
  recurringEventId: z.string().nullish(),
  summary: z.string().default(""),
  description: z.string().default(""),
  location: z.string().nullable().optional(),
  start: EventTimeSchema,
  end: EventTimeSchema.optional(),
  created: z.string().optional(),
  updated: z.string().optional(),
  extendedProperties: z
    .object({ private: z.record(z.string(), z.string()).optional() })
    .optional(),
});
type ApiEvent = z.infer<typeof ApiEventSchema>;
const ListSchema = z.object({
  items: z.array(ApiEventSchema).default([]),
  nextPageToken: z.string().optional(),
});

export type CalendarErrorKind = "not-configured" | "no-access" | "unavailable" | "not-ours";

export class CalendarError extends Error {
  override name = "CalendarError";
  constructor(readonly kind: CalendarErrorKind, message: string, readonly status?: number) {
    super(message);
  }
}

export interface GoogleCalendarOptions {
  calendarId: string | undefined;
  getAccessToken: GetAccessToken;
  timeZone: string;
  fetch?: typeof fetch;
  log?: Logger;
  /** How reads are retried. Tests pass short delays. */
  retryPolicy?: RetryPolicy;
  sleep?: Sleep;
}

export class GoogleCalendarStore implements CalendarStore {
  private readonly fetch: typeof fetch;
  private readonly log: Logger;

  constructor(private readonly options: GoogleCalendarOptions) {
    this.fetch = options.fetch ?? fetch;
    this.log = options.log ?? defaultLog;
  }

  /** `byPerson` (#162): no marker paragraph and no createdBy property, so the event is a person's. */
  async add(event: ProposedEvent, options: { proposed: boolean; signal?: AbortSignal; forEventId?: string; byPerson?: boolean }): Promise<StoredEvent> {
    const body = {
      // An event over several days (#228) ends on its last day.
      ...this.toApiBody(event, options.proposed, parse(event.details), !options.byPerson, spanOf(event)),
      extendedProperties: {
        private: {
          ...(options.byPerson ? {} : { [PROP_CREATED_BY]: CREATED_BY_VALUE }),
          [PROP_PROPOSED]: String(options.proposed),
          ...(options.forEventId ? { [PROP_PARENT]: options.forEventId } : {}),
        },
      },
    };
    const created = ApiEventSchema.parse(await this.request("POST", "/events", body, options.signal));
    return this.toStored(created);
  }

  async listBetween(from: IsoDate, to: IsoDate): Promise<StoredEvent[]> {
    // Widen by a day each side so the UTC bounds always cover London's days,
    // then keep only events whose London date is in range.
    const params = new URLSearchParams({
      timeMin: `${addDays(from, -1)}T00:00:00Z`,
      timeMax: `${addDays(to, 2)}T00:00:00Z`,
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "250",
    });
    return this.listPages(params, (e) => e.date >= from && e.date <= to);
  }

  /** The events linked to `parentId` (a later pick-up), on any day: Google finds them by their private property. */
  async listLinked(parentId: string): Promise<StoredEvent[]> {
    const params = new URLSearchParams({
      privateExtendedProperty: `${PROP_PARENT}=${parentId}`,
      singleEvents: "true",
      maxResults: "250",
    });
    return this.listPages(params, () => true);
  }

  /** Proposed events after `after`, however far ahead: Google finds them by their private property. */
  async listProposedAfter(after: IsoDate): Promise<StoredEvent[]> {
    const params = new URLSearchParams({
      privateExtendedProperty: `${PROP_PROPOSED}=true`,
      timeMin: `${after}T00:00:00Z`,
      singleEvents: "true",
      orderBy: "startTime",
      maxResults: "250",
    });
    return this.listPages(params, (e) => e.date > after && e.proposed);
  }

  private async listPages(params: URLSearchParams, keep: (e: StoredEvent) => boolean): Promise<StoredEvent[]> {
    const events: StoredEvent[] = [];
    let pageToken: string | undefined;
    do {
      if (pageToken) params.set("pageToken", pageToken);
      const page = ListSchema.parse(await this.request("GET", `/events?${params}`));
      for (const item of page.items) {
        if (item.status === "cancelled") continue;
        const stored = this.toStored(item);
        if (keep(stored)) events.push(stored);
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    return events;
  }

  async findMatching(event: ProposedEvent): Promise<StoredEvent | null> {
    const sameDay = await this.listBetween(event.date, event.date);
    const wanted = normaliseTitle(event.title);
    return sameDay.find((e) => normaliseTitle(e.title) === wanted) ?? null;
  }

  async get(id: string): Promise<StoredEvent | null> {
    try {
      const raw = ApiEventSchema.parse(await this.request("GET", `/events/${encodeURIComponent(id)}`));
      return raw.status === "cancelled" ? null : this.toStored(raw);
    } catch (err) {
      // A deleted event is a 404 (or 410 once purged).
      if (err instanceof CalendarError && (err.status === 404 || err.status === 410)) return null;
      throw err;
    }
  }

  async remove(id: string, options: { personsOwnConversion?: boolean } = {}): Promise<void> {
    const path = `/events/${encodeURIComponent(id)}`;
    const existing = this.toStored(ApiEventSchema.parse(await this.request("GET", path)));
    if (!existing.createdByService && !options.personsOwnConversion) {
      throw new CalendarError("not-ours", "Refusing to delete an event a person created");
    }
    await this.request("DELETE", path);
  }

  /**
   * Reads the deleted event first (Google's get "always returns" cancelled
   * events, with their details on the organizer's calendar), checks it's
   * one Family Board made, then patches its status back to confirmed.
   * Google's docs say a cancelled event can be "restored (undeleted)" but
   * don't name the call; patching the status is what people report works.
   * Anything unexpected leaves the event deleted and throws.
   */
  async restore(id: string, options: { personsOwnConversion?: boolean } = {}): Promise<StoredEvent | null> {
    const path = `/events/${encodeURIComponent(id)}`;
    const current = await this.readForRestore(path);
    if (!current) return null;
    if (current.status !== "cancelled") return this.toStored(current); // already back
    if (!this.toStored(current).createdByService && !options.personsOwnConversion) {
      throw new CalendarError("not-ours", "Refusing to restore an event a person created");
    }
    const restored = ApiEventSchema.parse(await this.request("PATCH", path, { status: "confirmed" }));
    if (restored.status === "cancelled") throw new CalendarError("unavailable", "Calendar didn't restore the event");
    return this.toStored(restored);
  }

  /** The event as Google has it, or null if it's gone or Google kept only its ID. */
  private async readForRestore(path: string) {
    try {
      const parsed = ApiEventSchema.safeParse(await this.request("GET", path));
      return parsed.success ? parsed.data : null;
    } catch (err) {
      if (err instanceof CalendarError && (err.status === 404 || err.status === 410)) return null;
      throw err;
    }
  }

  /** Appends a paragraph to the description; nothing else changes. For a person's own note from the board. */
  async appendNote(id: string, paragraph: string): Promise<void> {
    const path = `/events/${encodeURIComponent(id)}`;
    const raw = ApiEventSchema.parse(await this.request("GET", path));
    const description = [raw.description.trim(), paragraph.trim()].filter(Boolean).join("\n\n");
    await this.request("PATCH", path, { description });
  }

  /**
   * Reads the event's description as it is now and merges into it (see
   * `withDetails`), so paragraphs Family Board doesn't own, such as a board
   * note added a moment ago, are kept.
   */
  async update(
    id: string,
    event: ProposedEvent,
    options: { proposed?: boolean; dropUntrustedLine?: boolean } = {},
  ): Promise<StoredEvent> {
    const path = `/events/${encodeURIComponent(id)}`;
    const raw = ApiEventSchema.parse(await this.request("GET", path));
    const existing = this.toStored(raw);
    if (!existing.createdByService) {
      throw new CalendarError("not-ours", "Refusing to change an event a person created");
    }
    const proposed = options.proposed ?? existing.proposed;
    if (hasHtml(raw.description)) {
      // Nothing is replaced; the new details go at the end (see withDetails).
      this.log.warn("calendar.html_description", { action: "appended" });
    }
    const withNew = withDetails(parse(raw.description), event.details);
    // Keep (confirming it) clears why it needed a check; an update that leaves it Proposed keeps the line.
    const merged = options.proposed === false ? withoutCheck(withNew) : withNew;
    const updated = ApiEventSchema.parse(
      await this.request("PATCH", path, {
        // An event over several days keeps how many days it covers.
        ...this.toApiBody(event, proposed, options.dropUntrustedLine ? withoutUntrustedLine(merged) : merged, true, spanOf(existing)),
        // Every private property is sent back, so the link to a main event is never lost.
        extendedProperties: {
          private: { ...raw.extendedProperties?.private, [PROP_CREATED_BY]: CREATED_BY_VALUE, [PROP_PROPOSED]: String(proposed) },
        },
      }),
    );
    return this.toStored(updated);
  }

  /**
   * A person's own change on the board: allowed on any event. The
   * description is merged as in `update`, then written back with its own
   * About, Proposed and marker paragraphs exactly as they were (it doesn't go
   * through `toApiBody`, which adds the marker). Private properties aren't
   * sent, so they stay as they are: a person's event never becomes Family
   * Board's.
   */
  async editOnBoard(id: string, event: BoardEventEdit, options: { restoreDescription?: string } = {}): Promise<StoredEvent> {
    const path = `/events/${encodeURIComponent(id)}`;
    const raw = ApiEventSchema.parse(await this.request("GET", path));
    if (hasHtml(raw.description)) this.log.warn("calendar.html_description", { action: "appended" });
    const current = parse(raw.description);
    // Undo puts the readable text back as it was. About, Proposed and the marker aren't part of that text, so they stay as they are now.
    const description =
      options.restoreDescription !== undefined
        ? build({ ...parse(options.restoreDescription), about: current.about, proposed: current.proposed, createdBy: current.createdBy })
        : build(withDetails(current, event.details));
    // An event over several days keeps how many days it covers (#226), so a change never cuts it to one.
    const { start, end } = timingFor(event, spanOf(this.toStored(raw)), this.options.timeZone);
    // Google keeps a date beside a dateTime unless it's cleared, so the one not used is sent as null.
    const timing = event.startTime
      ? { start: { ...start, date: null }, end: { ...end, date: null } }
      : { start: { ...start, dateTime: null }, end: { ...end, dateTime: null } };
    const updated = ApiEventSchema.parse(
      await this.request("PATCH", path, { summary: event.title, description, location: event.location ?? "", ...timing }),
    );
    return this.toStored(updated);
  }

  /**
   * A person's own "Who's it about?": rewrites only the About paragraph
   * (added, replaced or removed). Every other paragraph, and the private
   * properties, are left as they are.
   */
  async setAbout(id: string, about: string | null): Promise<StoredEvent> {
    const path = `/events/${encodeURIComponent(id)}`;
    const raw = ApiEventSchema.parse(await this.request("GET", path));
    if (hasHtml(raw.description)) this.log.warn("calendar.html_description", { action: "about" });
    const description = build({ ...parse(raw.description), about });
    const updated = ApiEventSchema.parse(await this.request("PATCH", path, { description }));
    return this.toStored(updated);
  }

  /** `description` already has the new details; this sets About, Proposed and the marker. */
  private toApiBody(event: ProposedEvent, proposed: boolean, description: EventDescription, marked = true, span = 0) {
    const timing = timingFor(event, span, this.options.timeZone);
    return {
      summary: event.title,
      // An HTML description may have the marker inside a paragraph; don't add it twice.
      description: build({
        ...description,
        about: event.about,
        proposed,
        createdBy: marked && (description.createdBy || !description.paragraphs.some((p) => p.text.includes(CREATED_BY_MARKER))),
      }),
      ...(event.location ? { location: event.location } : {}),
      ...timing,
    };
  }

  private toStored(e: ApiEvent): StoredEvent {
    const tz = this.options.timeZone;
    const start = e.start.dateTime ? localNow(new Date(e.start.dateTime), tz) : null;
    const end = e.end?.dateTime ? localNow(new Date(e.end.dateTime), tz) : null;
    const props = e.extendedProperties?.private ?? {};
    const { about } = parse(e.description);
    const date = start?.date ?? (e.start.date ?? "").slice(0, 10);
    // An all-day event's end date is the day after its last day. A timed one
    // that ends on a later date runs until then, unless it ends at midnight.
    const lastDate = start
      ? end && end.date > start.date ? (end.time === "00:00" ? addDays(end.date, -1) : end.date) : null
      : e.end?.date ? addDays(e.end.date.slice(0, 10), -1) : null;
    return {
      id: e.id,
      title: e.summary,
      date,
      ...(lastDate && lastDate > date ? { lastDate } : {}),
      startTime: start?.time ?? null,
      endTime: end?.time ?? null,
      location: e.location ?? null,
      about,
      details: readableText(e.description),
      proposed: props[PROP_PROPOSED] === "true",
      createdByService: props[PROP_CREATED_BY] === CREATED_BY_VALUE || e.description.includes(CREATED_BY_MARKER),
      createdAt: e.created ?? null,
      updatedAt: e.updated ?? null,
      forEventId: props[PROP_PARENT] ?? null,
      ...(e.recurringEventId ? { recurring: true } : {}),
    };
  }

  /** Reads (GET) are retried on network errors, 429 and 5xx; writes never are. See retry.ts. */
  private request(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const calendarId = this.options.calendarId;
    if (!calendarId) {
      this.log.error("calendar.not_configured", { setting: "GOOGLE_CALENDAR_ID" });
      return Promise.reject(new CalendarError("not-configured", "GOOGLE_CALENDAR_ID is not set"));
    }
    return withReadRetries(() => this.attempt(calendarId, method, path, body, signal), {
      service: "calendar",
      method,
      signal,
      log: this.log,
      policy: this.options.retryPolicy,
      sleep: this.options.sleep,
    });
  }

  private async attempt(
    calendarId: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
  ): Promise<{ ok: true; value: unknown } | { ok: false; failure: AttemptFailure }> {
    let res: Response;
    try {
      const token = await abortable(this.options.getAccessToken(), signal);
      res = await this.fetch(`${API}/calendars/${encodeURIComponent(calendarId)}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: withTimeout(signal, REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      return {
        ok: false,
        failure: {
          error: new CalendarError("unavailable", `Calendar ${method} failed: ${errorKind(err)}`),
          retryable: true,
          fields: { error: errorKind(err) },
        },
      };
    }
    // Reading one event that has since been deleted: an ordinary answer, not a fault.
    const oneEvent = method === "GET" && ONE_EVENT_PATH.test(path);
    if (oneEvent && (res.status === 404 || res.status === 410)) {
      return {
        ok: false,
        failure: {
          error: new CalendarError("unavailable", `Calendar ${method} returned ${res.status}`, res.status),
          retryable: false,
          fields: { status: res.status },
          alreadyLogged: true,
        },
      };
    }
    // Going too fast: a 429, or a 403 whose reason says so (#117). Google
    // turned the request away before doing anything, so even a write may retry.
    const reason = res.status === 403 || res.status === 429 ? await errorReason(res) : undefined;
    if (res.status === 429 || (reason !== undefined && RATE_LIMIT_REASONS.has(reason))) {
      const wait = retryAfterMs(res.headers.get("Retry-After"));
      this.log.warn("calendar.rate_limited", { method, status: res.status, ...(reason ? { reason } : {}) });
      return {
        ok: false,
        failure: {
          error: new CalendarError("unavailable", `Calendar ${method} was rate limited (${res.status})`, res.status),
          retryable: true,
          refusedBeforeWriting: true,
          retryAfterMs: wait,
          fields: { status: res.status, ...(reason ? { reason } : {}) },
        },
      };
    }
    if (res.status === 403 || res.status === 404) {
      // The usual cause: the calendar hasn't been shared with the service account.
      this.log.error("calendar.no_access", {
        method,
        status: res.status,
        // Google's fixed code (e.g. "forbidden"), never personal data.
        ...(reason ? { reason } : {}),
        hint: "Share the Family calendar with the Cloud Run service account (Make changes to events)",
      });
      return {
        ok: false,
        failure: {
          error: new CalendarError("no-access", `Calendar ${method} returned ${res.status}`, res.status),
          retryable: false,
          fields: { status: res.status },
          alreadyLogged: true,
        },
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        failure: {
          error: new CalendarError("unavailable", `Calendar ${method} returned ${res.status}`, res.status),
          retryable: isRetryableStatus(res.status),
          retryAfterMs: retryAfterMs(res.headers.get("Retry-After")),
          fields: { status: res.status },
        },
      };
    }
    // DELETE answers 204 with no body.
    // The timeout signal covers the body too, so a slow or cut-off body is a failed attempt like any other.
    try {
      const text = await res.text();
      return { ok: true, value: text ? (JSON.parse(text) as unknown) : null };
    } catch (err) {
      return {
        ok: false,
        failure: {
          error: new CalendarError("unavailable", `Calendar ${method} failed: ${errorKind(err)}`),
          retryable: true,
          fields: { error: errorKind(err) },
        },
      };
    }
  }
}

/**
 * Google's reasons for "too many requests", sent with a 403 (or 429). See
 * https://developers.google.com/calendar/api/guides/errors.
 */
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"]);

const ErrorBodySchema = z.object({
  error: z.object({ errors: z.array(z.object({ reason: z.string().max(64).optional() })).optional() }).optional(),
});

/** The first `reason` in a Google error body, or undefined if there isn't one or it can't be read. */
async function errorReason(res: Response): Promise<string | undefined> {
  try {
    const parsed = ErrorBodySchema.safeParse(JSON.parse(await res.text()));
    return parsed.success ? parsed.data.error?.errors?.[0]?.reason : undefined;
  } catch {
    return undefined;
  }
}

/** A path for one event, e.g. /events/abc123 (no query, no sub-resource). */
const ONE_EVENT_PATH = /^\/events\/[^/?]+$/;

/** The given end time if it's after the start; otherwise an hour later, capped at 23:59. */
/** How many days an event covers after its first: 0 for one day. */
export function spanOf(e: Pick<StoredEvent, "date" | "lastDate">): number {
  return e.lastDate && e.lastDate > e.date ? daysBetween(e.date, e.lastDate) : 0;
}

/**
 * Google's start and end for an event covering `span` days after its first.
 * A timed event ends on its last day at its end time, where "00:00" is the
 * midnight after that day (as toStored reads it back). An all-day event's end
 * is the day after its last day.
 */
export function timingFor(
  event: Pick<ProposedEvent, "date" | "startTime" | "endTime">,
  span: number,
  timeZone: string,
): { start: { date: string } | { dateTime: string; timeZone: string }; end: { date: string } | { dateTime: string; timeZone: string } } {
  const last = addDays(event.date, span);
  if (!event.startTime) return { start: { date: event.date }, end: { date: addDays(last, 1) } };
  const endTime = event.endTime === "00:00" ? "00:00" : span > 0 ? (event.endTime ?? event.startTime) : endTimeFor(event.startTime, event.endTime);
  const endDay = endTime === "00:00" ? addDays(last, 1) : last;
  return {
    start: { dateTime: `${event.date}T${event.startTime}:00`, timeZone },
    end: { dateTime: `${endDay}T${endTime}:00`, timeZone },
  };
}

export function endTimeFor(start: string, end: string | null): string {
  if (end && end > start) return end;
  const [h, m] = start.split(":").map(Number) as [number, number];
  const minutes = Math.min(h * 60 + m + 60, 23 * 60 + 59);
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

function normaliseTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
