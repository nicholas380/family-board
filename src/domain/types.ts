import { z } from "zod";
import { daysBetween } from "../time.js";

/**
 * Used instead of zod's `.int()`. zod 4's `.int()` also rejects whole numbers
 * above Number.MAX_SAFE_INTEGER, which zod 3 accepted; this keeps zod 3's
 * behaviour exactly (any finite whole number). test/schemaBehaviour.test.ts
 * pins it.
 */
export const WHOLE_NUMBER = "Expected a whole number";

/**
 * Shared shapes used across the service. Anything that comes from outside
 * (Claude's output, HTTP bodies) is validated against these schemas before use.
 */

/** Where an item came into the system. */
export const SourceSchema = z.enum([
  "school-email",
  "forwarded-email",
  "alexa",
  "siri",
  "share",
  "board",
  "chat",
  "manual",
  "daily-sweep",
]);
export type Source = z.infer<typeof SourceSchema>;

/** The chat assistants that can send to Family Board (#183, #190). */
export const CHAT_APPS = ["ChatGPT", "Claude"] as const;
export type ChatApp = (typeof CHAT_APPS)[number];

/** A calendar date in YYYY-MM-DD form, always in the family's timezone. */
export const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD");
export type IsoDate = z.infer<typeof IsoDateSchema>;

/** A time of day in HH:MM 24-hour form. */
export const TimeOfDaySchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Expected HH:MM");

/** Something someone has to do. Lives in Todoist. */
export const ProposedTaskSchema = z.object({
  title: z.string().min(1).max(200),
  dueDate: IsoDateSchema.nullable(),
  /** Todoist project name, from the rules Doc (for example "Kids" or "Shopping"). */
  project: z.string().min(1),
  /** Who the task is about, by first name, if anyone (for example "Jo"). */
  about: z.string().nullable(),
  /** Who should do it, by first name, if the rules or the request say so. */
  assignee: z.string().nullable(),
  /** Short note: where it came from, why this date, key details. */
  notes: z.string().max(1000).default(""),
});
export type ProposedTask = z.infer<typeof ProposedTaskSchema>;

/** The most days after the first an event can cover when it's made (#228). */
export const MAX_EVENT_SPAN_DAYS = 31;

/**
 * An event's last day must be after its first, and within
 * MAX_EVENT_SPAN_DAYS of it (so a misread "until June" can't make a
 * months-long bar). Anything else is dropped, leaving a one-day event.
 */
function checkLastDate<T extends { date: string; lastDate?: string | null }>(e: T): T {
  if (!("lastDate" in e)) return e;
  const span = e.lastDate ? daysBetween(e.date, e.lastDate) : 0;
  if (span >= 1 && span <= MAX_EVENT_SPAN_DAYS) return e;
  const { lastDate: _dropped, ...rest } = e;
  return rest as T;
}

/** Something happening at a set time. Lives in the Google Family calendar. */
const proposedEventFields = z.object({
  title: z.string().min(1).max(200),
  date: IsoDateSchema,
  /**
   * An event over several days (#228): its last day, inclusive. A timed
   * event's endTime is on this day. Blank or missing means one day. Claude's
   * tools send "" for none, to stay under the strict-tool union limit.
   */
  lastDate: z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), IsoDateSchema.nullable().optional()),
  /** Null means an all-day event. */
  startTime: TimeOfDaySchema.nullable(),
  endTime: TimeOfDaySchema.nullable(),
  location: z.string().nullable(),
  about: z.string().nullable(),
  /** Key details for answering questions later: price, what to bring, who can go. */
  details: z.string().max(2000).default(""),
});
export const ProposedEventSchema = proposedEventFields.transform(checkLastDate);
export type ProposedEvent = z.infer<typeof ProposedEventSchema>;

/**
 * Everything Claude proposes from one piece of input (an email, a voice
 * command, a screenshot). Items stay "proposed" until a person confirms them,
 * unless the rules say otherwise.
 */
/** Blank or missing becomes null. */
const optionalNote = (max: number) =>
  z.preprocess(
    (v) => (typeof v === "string" ? (v.trim() === "" ? null : v.trim()) : (v ?? null)),
    z.string().max(max).nullable(),
  ).default(null);

/**
 * Claude's tools send "" for "none" in free-text fields (to stay under the
 * strict-tool limit on nullable fields); the rest of the code sees null.
 * Null is still accepted.
 */
const blankIsNull = z.preprocess(
  (v) => (typeof v === "string" ? (v.trim() === "" ? null : v.trim()) : (v ?? null)),
  z.string().nullable(),
);

/**
 * `inferred` is false for what the person or email actually asked for, and
 * true for anything Claude added beyond that (a prep task, a reminder).
 * `assumed` says what Claude had to guess; `rule` (tasks) names the rules
 * Doc lead time a prep task follows. Which items go in as "Proposed" is
 * decided from these in `capture/confidence.ts`.
 */
export const ExtractedTaskSchema = ProposedTaskSchema.extend({
  about: blankIsNull,
  assignee: blankIsNull,
  inferred: z.boolean().default(false),
  assumed: optionalNote(300),
  rule: optionalNote(200),
  /**
   * For a prep task: the position (from 0) in `events` of the event it
   * prepares for, so code can link them. Null if it isn't for one.
   */
  forEvent: z.number().refine(Number.isInteger, WHOLE_NUMBER).min(0).nullable().default(null),
});
export type ExtractedTask = z.infer<typeof ExtractedTaskSchema>;
export const ExtractedEventSchema = proposedEventFields.extend({
  location: blankIsNull,
  about: blankIsNull,
  inferred: z.boolean().default(false),
  assumed: optionalNote(300),
  /**
   * A routine change at a set time (a later pick-up, an early finish) for
   * another event: its position (from 0) in `events`. Null if it isn't one.
   * Code decides whether it becomes a linked event or a note on the main
   * event (see changes/routine.ts). Only the email and share tools ask for it.
   */
  forEvent: z.number().refine(Number.isInteger, WHOLE_NUMBER).min(0).nullable().optional(),
  /** The same, for an item already on the board: its ref (E1). "" or null if it isn't one. */
  forRef: z
    .preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? null : v),
      z.string().regex(/^[ET][1-9]\d{0,3}$/, "Expected a ref like E1").nullable(),
    )
    .optional(),
}).transform(checkLastDate);
export type ExtractedEvent = z.infer<typeof ExtractedEventSchema>;

export const ExtractionSchema = z.object({
  events: z.array(ExtractedEventSchema),
  tasks: z.array(ExtractedTaskSchema),
  /** Plain-English reason when nothing was added, or anything uncertain. */
  summary: z.string().max(1000),
  /** True when the input had nothing actionable (information-only letters). */
  informationOnly: z.boolean(),
});
export type Extraction = z.infer<typeof ExtractionSchema>;

/**
 * An item the service already created, as Claude sees it: a short opaque
 * ref (E1 for events, T1 for tasks), never its real ID. Code maps refs back.
 */
export const ItemRefSchema = z.string().regex(/^[ET][1-9]\d{0,3}$/, "Expected a ref like E1 or T1");

/** Fields to change on an existing item. Null means "leave as it is". */
export const ItemChangesSchema = z.object({
  title: z.string().min(1).max(200).nullable(),
  date: IsoDateSchema.nullable(),
  startTime: TimeOfDaySchema.nullable(),
  endTime: TimeOfDaySchema.nullable(),
  location: z.string().max(300).nullable(),
  details: z.string().max(2000).nullable(),
  /**
   * New facts to add alongside the details already there (uniform, cost,
   * what to bring), rather than replacing them. "" (or missing) for none.
   */
  moreDetails: z.preprocess((v) => (typeof v === "string" && v.trim() ? v.trim() : undefined), z.string().max(1000).optional()),
  dueDate: IsoDateSchema.nullable(),
});
export type ItemChanges = z.infer<typeof ItemChangesSchema>;

/** The longest change a person can type on the board. */
export const BOARD_CHANGE_TEXT_MAX = 300;

/**
 * Claude's answer to a change typed on the board (the record_change tool):
 * whether it understood, a one-line reason (shown when nothing changes), and
 * the item's new fields (null: leave as it is). Anything else Claude sends
 * is dropped here. The code checks it further before showing a preview (see
 * board/change.ts).
 */
export const BoardChangeAnswerSchema = z.object({
  understood: z.boolean(),
  reason: z.string().max(300).transform((r) => r.replace(/\s+/g, " ").trim()),
  ...ItemChangesSchema.shape,
});
export type BoardChangeAnswer = z.infer<typeof BoardChangeAnswerSchema>;

export const ItemUpdateSchema = z.object({
  ref: ItemRefSchema,
  changes: ItemChangesSchema,
  reason: z.string().min(1).max(500),
});
export type ItemUpdate = z.infer<typeof ItemUpdateSchema>;

export const ItemCancellationSchema = z.object({
  ref: ItemRefSchema,
  reason: z.string().min(1).max(500),
});
export type ItemCancellation = z.infer<typeof ItemCancellationSchema>;

/** "" (or null, or missing) means "leave as it is"; anything else must match. */
const blankOr = <T extends z.ZodType<string>>(schema: T) =>
  z.preprocess((v) => (typeof v === "string" ? (v.trim() === "" ? null : v.trim()) : (v ?? null)), schema.nullable());

/**
 * A change Claude suggests to a person's event (#81). Nothing is written to
 * the event: code turns it into a `suggested` record for the Inbox (see
 * changes/suggest.ts). The tool sends "" for "leave as it is", so it adds no
 * union-type parameters (see claudeShared.ts).
 */
export const ItemSuggestionSchema = z.object({
  ref: ItemRefSchema,
  changes: z.object({
    title: blankOr(z.string().max(200)),
    date: blankOr(IsoDateSchema),
    startTime: blankOr(TimeOfDaySchema),
    endTime: blankOr(TimeOfDaySchema),
    location: blankOr(z.string().max(300)),
    details: blankOr(z.string().max(2000)),
  }),
  reason: z.string().min(1).max(500),
});
export type ItemSuggestion = z.infer<typeof ItemSuggestionSchema>;

/**
 * A change heard on the wall board (#80): "the rugby on Sunday is now away".
 * `refs` are every listed item the words could mean (Claude never picks
 * between look-alikes; the person does). Refs are checked against the list
 * in code, so an odd one is dropped there rather than failing the whole
 * answer. "" means "leave as it is", so the tool adds no union-type
 * parameters (see claudeShared.ts).
 */
export const HeardChangeSchema = z.object({
  refs: z.array(z.string().max(10)).max(20),
  title: blankOr(z.string().max(200)),
  date: blankOr(IsoDateSchema),
  startTime: blankOr(TimeOfDaySchema),
  endTime: blankOr(TimeOfDaySchema),
  location: blankOr(z.string().max(300)),
  details: blankOr(z.string().max(2000)),
  reason: z.string().max(300).transform((r) => r.replace(/\s+/g, " ").trim()),
});
export type HeardChange = z.infer<typeof HeardChangeSchema>;

/**
 * What the capture extractor gets back. From the wall board it may also
 * hold changes to listed items, and whether the words asked to delete or
 * cancel something (which the board refuses). Other sources never have them.
 */
export const CaptureExtractionSchema = ExtractionSchema.extend({
  changes: z.array(HeardChangeSchema).max(10).optional(),
  deleteAsked: z.boolean().optional(),
});
export type CaptureExtraction = z.infer<typeof CaptureExtractionSchema>;

/**
 * What the email job and /share get back: new items, changes to items the
 * service already made, and suggested changes to a person's events.
 */
export const EmailExtractionSchema = ExtractionSchema.extend({
  updates: z.array(ItemUpdateSchema).max(20).default([]),
  cancellations: z.array(ItemCancellationSchema).max(20).default([]),
  suggestions: z.array(ItemSuggestionSchema).max(20).default([]),
});
export type EmailExtraction = z.infer<typeof EmailExtractionSchema>;

/**
 * One thing the quick check heard in an Alexa request (#143), for Alexa's
 * "I'll add … OK?" while the full capture finishes in the background. Only
 * spoken back, never written anywhere: the background capture decides what
 * is actually saved. Anything odd is dropped rather than failing the check.
 */
export const QuickHeardSchema = z.object({
  what: z.string().trim().min(1).max(80),
  kind: z.enum(["event", "shopping", "task"]),
  date: IsoDateSchema.nullable().catch(null),
  /** An event over several days: its last day. "" or anything odd is dropped. */
  lastDate: IsoDateSchema.optional().catch(undefined),
});
export type QuickHeard = z.infer<typeof QuickHeardSchema>;

export const QuickCheckAnswerSchema = z.object({
  items: z.array(z.unknown()).max(20).transform((items) =>
    items.flatMap((i) => {
      const parsed = QuickHeardSchema.safeParse(i);
      return parsed.success ? [parsed.data] : [];
    }),
  ),
});
export type QuickCheckAnswer = z.infer<typeof QuickCheckAnswerSchema>;
