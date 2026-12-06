import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { JSX } from "hono/jsx/jsx-runtime";
import { NonceContext } from "../board/nav.js";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { getCookie, setCookie } from "hono/cookie";
import type { ActivityRecord } from "../activity/log.js";
import { ACTIONS, NOTE_MAX, SEEN_MAX, statusFor, type ActionInput, type ActionName, type BoardActions } from "../board/actions.js";
import type { ConvertInput } from "../board/convert.js";
import { HEARD_MESSAGES, type BoardChanges, type HeardResult, type SuggestionResult } from "../board/change.js";
import { buildInbox, readInboxRecords } from "../board/inbox.js";
import { ISLANDS_BUDGET_KB, type IslandsAsset } from "../board/islandsAsset.js";
import {
  ADD_PLACEHOLDER,
  ADD_TEXT_MAX,
  ADDS_PER_HOUR,
  AUDIO_MAX_BYTES,
  CHANGE_PLACEHOLDER,
  CHANGE_TEXT_MAX,
  MESSAGES,
  ORIGINAL_EMAIL,
  originalFileLabel,
  SHOPPING_MAX,
  TAB_ADD,
  TRANSCRIBES_PER_HOUR,
  type ActionOutcome,
  type AddedItem,
  type HeardChoice,
  type ApiResult,
  type TabAddKind,
  type TabAddPreview,
  type TranscribeResult,
  type UndoAction,
} from "../board/shared.js";
import {
  CONNECTION_PREFIX,
  csrfMatches,
  SESSION_COOKIE,
  SESSION_DAYS,
  type BoardAuth,
  type ValidSession,
} from "../board/auth.js";
import { buildAttention } from "../board/attention.js";
import type { BoardData, BoardDataService, BoardItem } from "../board/data.js";
import {
  AddedPage,
  AddTextPage,
  AdminCodePage,
  AdminListPage,
  BusyPage,
  ChangePage,
  ChangePreviewPage,
  HeardChoicesPage,
  ItemPage,
  AboutPage,
  MovePage,
  ConvertPage,
  ConvertPreviewPage,
  ClaimPage,
  LockedPage,
  LoginPage,
  NotePage,
  NotSetUpPage,
  OriginalPage,
  AttachmentPage,
  type OriginalView,
  ScreenPage,
  TabAddPage,
} from "../board/pages.js";
import type { TabAdds } from "../board/tabAdd.js";
import { RateLimiter } from "../auth/rateLimit.js";
import { describeBrowser } from "../board/browser.js";
import type { CaptureInput, CaptureOutcome } from "../capture/service.js";
import { type BoardSettings, DEFAULT_BOARD_NAME, DEFAULT_SETTINGS, isDim, nightColours } from "../board/settings.js";
import { ScreensaverPage } from "../board/screensaver.js";
import { touchesFor } from "../board/seasonal.js";
import { BoardStateBusyError } from "../board/state.js";
import { tabs } from "../board/tabs/index.js";
import type { BoardTab } from "../board/tabs/types.js";
import { BACK_PATHS, Shell } from "../board/view.js";
import { aboutNames as aboutNamesOf } from "../integrations/eventDescription.js";
import { SpeechError } from "../integrations/speech.js";
import { isMoveProject, MOVE_PROJECTS, type EmailAttachmentInfo, type EmailMessage, type GmailReader, type SharedFileStore, type SpeechToText } from "../integrations/types.js";
import { ATTACHMENT_MAX_BYTES, fileSize, kindOf, sentLine, sniffViewable, viewableKind, type ViewableType } from "../board/original.js";
import { renderPdfPage, type PdfPageResult } from "../board/pdfPages.js";
import { OriginalCache } from "../board/originalCache.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";
import { localNow } from "../time.js";

/**
 * The wall board: /board and everything under it.
 *
 * - /board/login pairs a screen with a code from the authenticator app.
 * - Everything else needs a paired screen's session cookie; without one,
 *   pages redirect to /board/login and JSON answers 401.
 * - Every POST must carry the CSRF token (form field `_csrf`, or the
 *   X-CSRF-Token header for scripts). SameSite alone isn't relied on.
 * - Every response forbids framing and caching, and the one inline script
 *   runs only with this request's nonce (Content-Security-Policy).
 * - /board, /board/calendar, /board/tasks and /board/shopping are the tabs.
 *   /board/screen shows this screen's name and browser version.
 *   /board/screensaver is Fully Kiosk's URL screensaver: the green and the house.
 *   /board/ping answers 204, so the page can check the service is reachable
 *   before it reloads.
 * - /board/static/islands.<hash>.js is the Preact islands bundle (no session
 *   needed, cached for good). POST /board/api/actions/:action is the JSON
 *   version of the action forms, for the islands: the CSRF token must come
 *   in the X-CSRF-Token header, and it runs the same BoardActions.
 * - /board/original?kind=&id= is the email an item came from (#198), as
 *   plain text, read from Gmail by the message ID on that item (never one
 *   in the request). /board/original/attachment shows one of its images,
 *   or one page of a PDF drawn as a picture (?p=), by position in that
 *   message, fetched as it's opened; /board/original/file is the file itself.
 *   A PDF's page is sent at once, and /board/original/page draws its
 *   picture, while a spinner shows. The message, files and drawn pages are
 *   kept in memory for a few minutes (OriginalCache).
 * - /board/original/shared?kind=&id= is the shared PDF or image an item
 *   came from (#199), read from storage by the key on that item (never one
 *   in the request), shown as /original/attachment shows a file:
 *   /original/shared/page draws a PDF's page, /original/shared/file is the
 *   file itself.
 * - /board/change is the no-JavaScript way to change one item: type the
 *   change, Preview (change-preview), then Apply (change-apply). The Undo
 *   after it is change-undo. All three are also JSON actions. See
 *   board/change.ts.
 * - /board/voice-add is Home's "Say or type what to add" box: a sentence
 *   goes through the same voice capture as Siri and Alexa (source "board",
 *   said by the screen's name), and the answer page shows what was saved.
 *   POST /board/api/actions/voice-add is the same for the add island, and
 *   answers with each saved item and where it went (#101). The words are
 *   never put in the address or logged. If the words change an item on the
 *   board (#80), the answer is the Change button's preview (or a choice of
 *   items, each with its preview), and Apply is change-apply as usual.
 *   Adds in the same words are saved straight away. Changes are Home only:
 *   Shopping's mic sends place "shopping" and is told to use Home.
 * - POST /board/api/transcribe is the mic on Home and Shopping (#78): the
 *   body is the recording (audio/webm, up to AUDIO_MAX_BYTES), turned into
 *   text by Speech-to-Text and answered as { ok, text }. Nothing is saved:
 *   the person checks the words and Add sends them to voice-add. The audio
 *   stays in memory, and neither it nor the text is logged.
 * - Home and Tasks read the activity log once each render, for the Inbox.
 *   inbox-seen and inbox-seen-all (forms and JSON) mark Inbox rows Seen.
 *   suggestion-apply and suggestion-ignore (forms and JSON) send a
 *   suggestion row's record IDs; Apply's Undo is change-undo (#82).
 */

export interface BoardDeps {
  auth: BoardAuth;
  data: BoardDataService;
  actions: BoardActions;
  log?: Logger;
  /** The family's timezone, for the clock and the attention strip. */
  timeZone?: string;
  now?: () => Date;
  /** Who can say "I'll do it": the people with phones set up (VOICE_TOKENS' names). */
  people?: string[];
  /** The built islands bundle, or null to send plain pages only. */
  islands?: IslandsAsset | null;
  /** The activity log, for the Inbox. Without it, the Inbox shows only what needs a person. */
  activity?: { list(options: { since?: Date }): Promise<ActivityRecord[]> };
  /** Changing one item from the board. Without it (no Claude settings), there's no Change button. */
  changes?: BoardChanges;
  /**
   * The voice capture Siri and Alexa use, for Home's "Say or type what to
   * add" box (source "board"). Without it (no Claude settings), there's no box.
   */
  capture?: (input: CaptureInput) => Promise<CaptureOutcome>;
  /** Adds from the box per screen session; see ADDS_PER_HOUR. */
  addLimiter?: RateLimiter;
  /** Speech-to-text for the mic. Without it (or without `capture`), there's no mic button. */
  speech?: SpeechToText;
  /** Clips per screen session; see TRANSCRIBES_PER_HOUR. */
  transcribeLimiter?: RateLimiter;
  /** The Calendar and Tasks tabs' add boxes (#144). Without it (no Claude settings), there are no boxes. */
  tabAdds?: TabAdds;
  /**
   * Reads one email, and its attachments, for the "Original email" page
   * (#198): read-only, and only the message named on the item the board
   * sent. Without it (no Gmail settings), the page says email isn't set up.
   */
  gmail?: Pick<GmailReader, "getMessage" | "getAttachment">;
  /**
   * Reads a kept shared file (#199), read-only, only by the key on the item
   * the board sent. Without it (no bucket), the page says it isn't kept.
   */
  sharedFiles?: Pick<SharedFileStore, "get">;
}

const CHANGE_ACTIONS = ["change-preview", "change-apply", "change-undo"] as const;
type ChangeAction = (typeof CHANGE_ACTIONS)[number];
const isChangeAction = (a: string): a is ChangeAction => (CHANGE_ACTIONS as readonly string[]).includes(a);

/** Making a task into an event, or an event into a task (#162): plain forms only. */
const CONVERT_ACTIONS = ["convert-preview", "convert", "unconvert"] as const;
type ConvertAction = (typeof CONVERT_ACTIONS)[number];
const isConvertAction = (a: string): a is ConvertAction => (CONVERT_ACTIONS as readonly string[]).includes(a);
/** A Preview's stamp (board/convert.ts). */
const STAMP = /^[0-9a-f]{32}$/;

const INBOX_ACTIONS = ["inbox-seen", "inbox-seen-all"] as const;
type InboxAction = (typeof INBOX_ACTIONS)[number];
const isInboxAction = (a: string): a is InboxAction => (INBOX_ACTIONS as readonly string[]).includes(a);
const SUGGESTION_ACTIONS = ["suggestion-apply", "suggestion-ignore"] as const;
type SuggestionAction = (typeof SUGGESTION_ACTIONS)[number];
const isSuggestionAction = (a: string): a is SuggestionAction => (SUGGESTION_ACTIONS as readonly string[]).includes(a);
/** The records a Seen form or call sends: IDs separated by commas. */
const RECORDS_MAX_CHARS = SEEN_MAX * 65;
const recordIds = (v: string) => v.split(",").map((r) => r.trim()).filter(Boolean);

/** Finds an item anywhere on the board, for the note and claim pages. */
function findItem(data: BoardData, kind: "task" | "event", id: string): BoardItem | undefined {
  const all = [
    ...data.today.events, ...data.today.tasks,
    ...data.tomorrow.events, ...data.tomorrow.tasks, ...data.tomorrow.prep,
    ...data.needsSorting, ...data.week.flatMap((d) => d.items), ...data.shopping,
    ...data.calendar.flatMap((d) => d.events), ...data.projects.flatMap((p) => p.items),
    ...data.openItems,
  ];
  return all.find((i) => i.kind === kind && i.id === id);
}

type BoardEnv = { Variables: { session: ValidSession; nonce: string } };

/**
 * Sends a page, with this request's nonce available to Layout (its tap
 * feedback script, NAV_SCRIPT). Every page a paired screen sees goes
 * through this; the ones before signing in (login, locked, not set up) stay
 * without script, with plain c.html.
 */
function html(c: Context<BoardEnv>, page: JSX.Element, status?: ContentfulStatusCode) {
  return c.html(<NonceContext.Provider value={c.get("nonce")}>{page}</NonceContext.Provider>, status);
}

/** An attachment from Gmail, or a kept shared file, that the board can show, or why not. */
type Unviewable = { ok: false; status: 404 | 415 | 503; message: string };
type ViewableBytes = { ok: true; bytes: Uint8Array; type: ViewableType } | Unviewable;

/** What's known about a PDF once a page of it has been drawn: how many pages, or why it can't be shown. */
type PdfInfo = { pages: number; totalPages: number } | "unreadable" | "refused";

/**
 * A file the board can show (an email's attachment, or a kept shared file),
 * as the attachment page, the PDF page and the file routes use it.
 */
interface FileSource {
  /** Unique to this file, for OriginalCache. */
  id: string;
  kind: "image" | "pdf";
  /** Fetches the bytes, checked by their first bytes, or says why not. Never throws. */
  load: () => Promise<ViewableBytes>;
}

const BACKS = new Set(Object.values(BACK_PATHS));

function securityHeaders(nonce: string): Record<string, string> {
  return {
    "Content-Security-Policy": [
      "default-src 'self'",
      `script-src 'nonce-${nonce}'`,
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src https://fonts.gstatic.com",
      "img-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "form-action 'self'",
    ].join("; "),
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
}

const DEFAULT_SCREEN_NAME = "Kitchen";
const ID = /^[A-Za-z0-9_-]{1,100}$/;

function wantsJson(c: Context): boolean {
  return (
    c.req.path.endsWith("/data") || c.req.path.startsWith("/board/api/") || (c.req.header("Accept") ?? "").includes("application/json")
  );
}

function setSessionCookie(c: Context, sessionId: string) {
  setCookie(c, SESSION_COOKIE, sessionId, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/board",
    maxAge: SESSION_DAYS * 86_400,
  });
}

/** Applies a keypad press to the digits so far. */
function press(entered: string, key: string): string {
  const digits = entered.replace(/\D/g, "").slice(0, 6);
  if (/^\d$/.test(key)) return digits.length < 6 ? digits + key : digits;
  if (key === "back") return digits.slice(0, -1);
  if (key === "clear") return "";
  return digits;
}

const text = (v: unknown) => (typeof v === "string" ? v : "");

const ApiActionName = z.enum(ACTIONS as [ActionName, ...ActionName[]]);
const ApiItem = z
  .object({
    kind: z.enum(["task", "event"]),
    id: z.string().regex(ID),
    /** note: 1 to 500 characters once trimmed. */
    text: z.string().trim().min(1).max(NOTE_MAX).optional(),
    /** claim: one of the board's people. */
    name: z.string().max(40).optional(),
    /** claim: let go of it, so nobody is doing it (#110). */
    release: z.literal("1").optional(),
    /** about: the household's names, separated by commas. "" means nobody in particular. */
    names: z.string().max(200).optional(),
    /** move: Admin, Home or Kids. */
    project: z.enum(MOVE_PROJECTS).optional(),
  })
  .strict();
/** convert-start, convert-preview, convert and unconvert (#162). For unconvert, `kind` and `id` are the new item's. */
const ApiConvert = z
  .object({
    kind: z.enum(["task", "event"]),
    id: z.string().regex(ID),
    date: z.string().max(20).optional(),
    startTime: z.string().max(10).optional(),
    endTime: z.string().max(10).optional(),
    project: z.string().max(20).optional(),
    stamp: z.string().regex(STAMP).optional(),
  })
  .strict();
const ApiChangePreview = z
  .object({ kind: z.enum(["task", "event"]), id: z.string().regex(ID), text: z.string().trim().min(1).max(CHANGE_TEXT_MAX) })
  .strict();
/** change-apply and change-undo: `id` is the change's token. */
const ApiChangeToken = z.object({ kind: z.enum(["task", "event"]).optional(), id: z.string().regex(ID) }).strict();
const ApiSeen = z.object({ records: z.string().max(RECORDS_MAX_CHARS) }).strict();
const ApiAdd = z
  .object({ title: z.string().transform((t) => t.replace(/\s+/g, " ").trim()).pipe(z.string().min(1).max(SHOPPING_MAX)) })
  .strict();

/** One JSON add from Home's box; the server trims and checks the length itself. */
const ApiVoiceAdd = z.object({ text: z.string().max(ADD_TEXT_MAX * 4), place: z.enum(["home", "shopping"]).optional() }).strict();
/** A tab's add box (#144): the preview, then Add with its token. */
const TabAddKindSchema = z.enum(["event", "task"]);
const ApiTabAddPreview = z.object({ kind: TabAddKindSchema, text: z.string().max(ADD_TEXT_MAX * 4) }).strict();
const ApiTabAddApply = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }).strict();

type AddResult =
  | { kind: "done"; typed: string; summary: string; added: AddedItem[]; choices?: HeardChoice[]; reason?: string }
  | { kind: "again" | "not-saved"; typed: string; summary: string }
  | { kind: "not-allowed" | "invalid" | "too-many" | "failed"; typed: string };

/** The message and status for an add that didn't go through. */
function addReply(r: Exclude<AddResult, { kind: "done" }>): [string, 200 | 400 | 429 | 503] {
  switch (r.kind) {
    case "not-allowed":
      return [MESSAGES["not-allowed"]!, 400];
    case "invalid":
      return [MESSAGES.invalid!, 400];
    case "too-many":
      return [MESSAGES["too-many-adds"]!, 429];
    case "failed":
      return [MESSAGES.failed!, 503];
    case "again":
      return [r.summary, 200];
    case "not-saved":
      return [r.summary, 503];
  }
}

export function boardRoute(deps: BoardDeps | null): Hono<BoardEnv> {
  const route = new Hono<BoardEnv>();

  route.use("*", async (c, next) => {
    const nonce = randomBytes(16).toString("base64");
    c.set("nonce", nonce);
    for (const [name, value] of Object.entries(securityHeaders(nonce))) c.header(name, value);
    await next();
  });

  if (!deps) {
    route.all("*", (c) => c.html(<NotSetUpPage />, 503));
    return route;
  }

  const log = deps.log ?? defaultLog;
  const { auth, data, actions, activity, changes, capture, tabAdds, gmail, sharedFiles } = deps;
  const addLimiter = deps.addLimiter ?? new RateLimiter(ADDS_PER_HOUR, 60 * 60_000);
  // The mic is only offered where its words can be added.
  const speech = capture ? deps.speech : undefined;
  const transcribeLimiter = deps.transcribeLimiter ?? new RateLimiter(TRANSCRIBES_PER_HOUR, 60 * 60_000);

  route.onError((err, c) => {
    if (err instanceof BoardStateBusyError) return c.html(<BusyPage />, 503);
    log.error("board.failed", { error: errorKind(err) });
    return wantsJson(c) ? c.json({ error: "Failed" }, 500) : c.text("Something went wrong.", 500);
  });

  // ---- The islands bundle (no session needed: it's the same for everyone) ----

  const islands = deps.islands ?? null;
  const islandsSrc = islands ? `/board/static/${islands.file}` : undefined;
  /** The bundle's gzipped size in KB, to one place, for the speed check (#202). */
  const islandsKb = islands ? Math.round(gzipSync(islands.code).length / 102.4) / 10 : null;
  route.get("/static/:file", (c) => {
    if (!islands || c.req.param("file") !== islands.file) return c.text("Not found", 404);
    c.header("Cache-Control", "public, max-age=31536000, immutable");
    c.header("Content-Type", "text/javascript; charset=utf-8");
    return c.body(islands.code);
  });

  // ---- Pairing (no session needed) ----

  route.get("/login", (c) => c.html(<LoginPage name={DEFAULT_SCREEN_NAME} entered="" />));

  route.post("/login", async (c) => {
    const form = await c.req.parseBody();
    const name = text(form.name).trim().slice(0, 40) || DEFAULT_SCREEN_NAME;
    const key = text(form.key);
    const entered = press(text(form.entered), key);
    if (!(/^\d$/.test(key) && entered.length === 6)) return c.html(<LoginPage name={name} entered={entered} />);

    const result = await auth.login(entered, name);
    if (result.ok) {
      setSessionCookie(c, result.sessionId);
      return c.redirect("/board", 303);
    }
    if (result.reason === "locked") return c.html(<LockedPage waitMinutes={result.waitMinutes} />, 429);
    return c.html(<LoginPage name={name} entered="" wrong />, 401);
  });

  // ---- Everything else needs a paired screen ----

  route.use("*", async (c, next) => {
    const session = await auth.session(getCookie(c, SESSION_COOKIE));
    if (!session) {
      return wantsJson(c) ? c.json({ error: "Unauthorized" }, 401) : c.redirect("/board/login", 302);
    }
    if (session.renewed) setSessionCookie(c, session.id);
    c.set("session", session);

    if (c.req.method === "POST") {
      const ct = c.req.header("Content-Type") ?? "";
      const form = ct.includes("form") ? await c.req.parseBody() : {};
      const presented = c.req.header("X-CSRF-Token") ?? text(form._csrf);
      if (!csrfMatches(session.id, presented)) {
        log.warn("board.csrf_failed", { screen: session.name });
        return wantsJson(c) ? c.json({ error: "Forbidden" }, 403) : c.text("This form has expired. Go back and try again.", 403);
      }
    }
    await next();
  });

  const timeZone = deps.timeZone ?? "Europe/London";
  const clock = deps.now ?? (() => new Date());
  const people = (deps.people ?? []).filter((p) => p.trim()).slice(0, 6);
  /**
   * The names the "Who's it about?" picker offers: the household as the
   * rules Doc names them (its colour lines), plus the people with phones.
   * Read from the Doc's settings each time, never hard-coded.
   */
  async function householdNames(): Promise<string[]> {
    return namesFrom(await data.settings().catch(() => DEFAULT_SETTINGS));
  }
  function namesFrom(settings: BoardSettings): string[] {
    const all: string[] = [];
    for (const n of [...settings.names, ...people]) {
      if (!all.some((x) => x.toLowerCase() === n.toLowerCase())) all.push(n);
    }
    return all.slice(0, 8);
  }
  /** The household's own spelling of each name asked for, or null if any isn't one of them. */
  function pickNames(asked: string[], household: string[]): string[] | null {
    const out: string[] = [];
    for (const a of asked) {
      const found = household.find((h) => h.toLowerCase() === a.trim().toLowerCase());
      if (!found) return null;
      if (!out.includes(found)) out.push(found);
    }
    // In the household's order, so the same people always read the same.
    return household.filter((h) => out.includes(h));
  }

  async function renderTab(c: Context<BoardEnv>, tab: BoardTab) {
    const session = c.get("session");
    const now = clock();
    const wantBought = tab.id === "shopping" && c.req.query("bought") === "1";
    const [boardData, settings, records, bought] = await Promise.all([
      data.get(),
      data.settings().catch((err: unknown) => {
        log.warn("board.settings_unavailable", { error: errorKind(err) });
        return DEFAULT_SETTINGS;
      }),
      tab.inbox ? readInboxRecords(activity, now, log) : Promise.resolve([]),
      wantBought
        ? data.bought().catch((err: unknown) => {
            log.warn("board.bought_unavailable", { error: errorKind(err) });
            return "unavailable" as const;
          })
        : Promise.resolve(undefined),
    ]);
    const local = localNow(now, timeZone);
    const night = isDim(local.time, settings);
    const dark = nightColours(night, settings);
    const household = namesFrom(settings);
    const msg = c.req.query("msg");
    const undo = c.req.query("undo");
    const restore = c.req.query("restore");
    const unconfirm = c.req.query("unconfirm");
    const undismiss = c.req.query("undismiss");
    const unabout = c.req.query("unabout");
    const unmove = c.req.query("unmove");
    const unconvert = c.req.query("unconvert");
    const unconfirmKind = c.req.query("kind") === "event" ? "event" : "task";
    const changeUndo = c.req.query("changeundo");
    const back = BACK_PATHS[tab.id];
    const inboxAll = tab.id === "home" && c.req.query("inbox") === "all";
    const motionCheck = tab.id === "home" && c.req.query("check") === "moments";
    const speedCheck = tab.id === "home" && c.req.query("check") === "speed" ? { bundleKb: islandsKb, budgetKb: ISLANDS_BUDGET_KB } : undefined;
    const undoAction: UndoAction | undefined =
      msg === "done" && undo && ID.test(undo)
        ? { action: "undo", id: undo }
        : msg === "kept" && unconfirm && ID.test(unconfirm)
          ? { action: "unconfirm", id: unconfirm, kind: unconfirmKind }
          : msg === "removed" && undismiss && ID.test(undismiss)
            ? { action: "undismiss", id: undismiss, kind: unconfirmKind }
          : msg === "about" && unabout && ID.test(unabout)
            ? { action: "unabout", id: unabout, kind: "event" }
          : msg?.startsWith("moved-") && unmove && ID.test(unmove)
            ? { action: "unmove", id: unmove, kind: "task" }
          : msg?.startsWith("converted-") && unconvert && ID.test(unconvert)
            ? { action: "unconvert", id: unconvert, kind: unconfirmKind }
          : msg === "deleted" && restore && ID.test(restore)
            ? { action: "restore", id: restore }
            : msg === "changed" && changeUndo && ID.test(changeUndo)
              ? { action: "change-undo", id: changeUndo }
              : undefined;
    return html(c, 
      <Shell
        title={tab.title.replace(DEFAULT_BOARD_NAME, settings.boardName)}
        tab={tab.id}
        nonce={c.get("nonce")}
        islandsSrc={islandsSrc}
        csrf={session.csrf}
        screen={session.name}
        night={night}
        nightColours={dark}
        settings={settings}
        time={local.time}
        date={local.date}
        dayName={local.dayName}
        attention={buildAttention(boardData, now, timeZone, settings)}
        unavailable={boardData.unavailable}
        message={msg}
        undo={undoAction}
        // The Inbox shown in full goes back to its first few rows at the next refresh.
        // So does the motion check (its script holds the refresh while it runs).
        refreshUrl={inboxAll || motionCheck || speedCheck ? "/board" : undefined}
        motionCheck={motionCheck}
        speedCheck={speedCheck}
      >
        {tab.render({
          data: boardData,
          csrf: session.csrf,
          settings,
          nightColours: dark,
          today: boardData.today.date,
          now,
          back,
          people,
          aboutNames: household,
          islands: Boolean(islandsSrc),
          query: { day: c.req.query("day"), inbox: inboxAll ? "all" : undefined, who: c.req.query("who") },
          timeZone,
          inbox: tab.inbox ? buildInbox(boardData, records, now) : null,
          canChange: Boolean(changes),
          canAdd: Boolean(capture),
          canTabAdd: Boolean(tabAdds),
          canSpeak: Boolean(speech),
          bought,
        })}
      </Shell>,
    );
  }

  for (const tab of tabs) {
    route.get(tab.id === "home" ? "/" : `/${tab.id}`, (c) => renderTab(c, tab));
  }

  route.get("/ping", (c) => c.body(null, 204));

  // What this screen's browser is, to see what the wall screen can run.
  route.get("/screen", async (c) => {
    const userAgent = (c.req.header("user-agent") ?? "").slice(0, 500);
    // Settings first, so the status is this read's (#231).
    await data.settings().catch((err: unknown) => log.warn("board.settings_unavailable", { error: errorKind(err) }));
    return html(c, 
      <ScreenPage
        name={c.get("session").name}
        browser={describeBrowser(userAgent)}
        userAgent={userAgent}
        settings={{ status: data.settingsStatus(), timeZone }}
      />,
    );
  });

  // Fully Kiosk's URL screensaver: the header's green and the house, nothing else.
  route.get("/screensaver", async (c) => {
    const settings = await data.settings().catch((err: unknown) => {
      log.warn("board.settings_unavailable", { error: errorKind(err) });
      return DEFAULT_SETTINGS;
    });
    const local = localNow(clock(), timeZone);
    const night = isDim(local.time, settings);
    return html(c, 
      <ScreensaverPage
        nonce={c.get("nonce")}
        night={night}
        nightColours={nightColours(night, settings)}
        date={local.date}
        time={local.time}
        touches={touchesFor(local.date, settings)}
        settings={settings}
      />,
    );
  });

  /** Reads ?kind, ?id and ?back for the note and claim pages, or null if they don't look right. */
  function itemQuery(c: Context<BoardEnv>) {
    const kind = c.req.query("kind");
    const id = c.req.query("id") ?? "";
    const back = c.req.query("back") ?? "";
    if ((kind !== "task" && kind !== "event") || !ID.test(id)) return null;
    return { kind: kind as "task" | "event", id, back: BACKS.has(back) ? back : "" };
  }

  /**
   * A row's actions without JavaScript (#151): the title's link. `do` says
   * which the row offered; each is checked again here, as its own page will.
   */
  route.get("/item", async (c) => {
    const q = itemQuery(c);
    const item = q ? findItem(await data.get(), q.kind, q.id) : undefined;
    if (!q || !item) return c.redirect("/board?msg=not-found", 303);
    const asked = new Set((c.req.query("do") ?? "").split(","));
    const query = `kind=${q.kind}&id=${encodeURIComponent(q.id)}&back=${encodeURIComponent(q.back)}`;
    const shopping = item.project === "Shopping";
    const household = asked.has("about") && q.kind === "event" ? await householdNames() : [];
    const actions: { href: string; label: string }[] = [];
    if (asked.has("claim") && q.kind === "task" && !shopping && !item.proposed && people.length > 0) {
      actions.push({ href: `/board/claim?${query}`, label: item.assignee ? "Change who's doing it" : "I'll do it" });
    }
    if (asked.has("note") && !shopping) actions.push({ href: `/board/note?${query}`, label: "Note" });
    if (asked.has("change") && changes && !shopping) actions.push({ href: `/board/change?${query}`, label: "Change" });
    if (household.length > 0) actions.push({ href: `/board/about?${query}`, label: "Who's it about" });
    if (asked.has("move") && q.kind === "task" && item.project && isMoveProject(item.project)) {
      actions.push({ href: `/board/move?${query}`, label: "Move to" });
    }
    if (asked.has("convert") && (q.kind === "event" || (item.project && isMoveProject(item.project)))) {
      actions.push({ href: `/board/convert?${query}`, label: q.kind === "task" ? "Make it an event" : "Make it a task" });
    }
    if (item.emailId && !shopping) actions.push({ href: `/board/original?${query}`, label: ORIGINAL_EMAIL });
    if (item.sharedFile && sharedFiles && !shopping) {
      actions.push({ href: `/board/original/shared?${query}`, label: originalFileLabel(item.sharedFile.kind) });
    }
    const details = shopping ? null : (item.details ?? null);
    if (actions.length === 0 && !details) return c.redirect(`/board${q.back}`, 303);
    return html(c, 
      <ItemPage kind={q.kind} id={q.id} title={item.title} back={q.back} source={shopping ? null : item.source} details={details} actions={actions} />,
    );
  });

  // ---- The original email an item came from (#198) ----

  /**
   * The item the board sent and the Gmail message it came from. The message
   * ID is read from the item's own notes or description, never from the
   * request, so no other message can be asked for. Null if there's no such item.
   */
  async function originalOf(c: Context<BoardEnv>) {
    const q = itemQuery(c);
    const item = q ? findItem(await data.get(), q.kind, q.id) : undefined;
    if (!q || !item || !item.emailId || item.project === "Shopping") return null;
    const query = `kind=${q.kind}&id=${encodeURIComponent(q.id)}&back=${encodeURIComponent(q.back)}`;
    return { q, item, emailId: item.emailId, query };
  }

  const UNREACHABLE = "Gmail couldn't be reached. Please try again in a minute.";
  const CANT_SHOW = "This file can't be shown on the board.";
  const SHARED_GONE = "This file is no longer kept. Files are kept for 90 days after the last thing on the board from them.";

  /** Whether the board is in its night colours now, so a page opened from it matches. */
  async function boardIsDark(): Promise<boolean> {
    const settings = await data.settings().catch(() => DEFAULT_SETTINGS);
    return nightColours(isDim(localNow(clock(), timeZone).time, settings), settings);
  }

  /** The original email's message, files and drawn pages, for a few minutes, in memory only (#198). */
  const originals = new OriginalCache(() => clock().getTime());

  /** The message, or why not: "gone" if Gmail no longer has it (deleted for good). */
  async function readEmail(emailId: string, screen: string): Promise<EmailMessage | "gone" | "unavailable"> {
    return originals.remember(
      `message:${emailId}`,
      async () => {
        try {
          return await gmail!.getMessage(emailId);
        } catch (err) {
          const status = (err as { status?: unknown }).status;
          // 404: deleted; 400: Gmail says the ID is no good, which is the same to a person.
          if (status === 404 || status === 400) return "gone";
          log.warn("board.original_failed", { screen, error: errorKind(err) });
          return "unavailable";
        }
      },
      (m) => (typeof m === "string" ? 0 : 2 * (m.text.length + m.subject.length) + 4096),
      (m) => typeof m !== "string",
    );
  }

  /** Attachment `n` of the message, if it's one the board can show: by position, so the ID is always that message's own. */
  function attachmentAt(email: EmailMessage, n: string | undefined) {
    if (!n || !/^\d{1,3}$/.test(n)) return null;
    const a = email.attachments[Number(n)];
    return a && viewableKind(a.mimeType) && a.size <= ATTACHMENT_MAX_BYTES ? a : null;
  }

  route.get("/original", async (c) => {
    const found = await originalOf(c);
    if (!found) return c.redirect("/board?msg=not-found", 303);
    const { q, item, emailId, query } = found;
    const night = await boardIsDark();
    const page = (view: OriginalView, status: 200 | 404 | 503 = 200) =>
      html(c, <OriginalPage heading={ORIGINAL_EMAIL} title={item.title} back={q.back} view={view} night={night} />, status);
    if (!gmail) return page({ state: "not-set-up" }, 503);
    const session = c.get("session");
    const email = await readEmail(emailId, session.name);
    if (email === "gone") return page({ state: "gone" }, 404);
    if (email === "unavailable") return page({ state: "unavailable" }, 503);
    log.info("board.original", { screen: session.name, kind: q.kind, attachments: email.attachments.length });
    return page({
      state: "found",
      subject: email.subject,
      from: email.fromAddress,
      sent: sentLine(email.sentAt, timeZone),
      body: email.text,
      attachments: email.attachments.map((a, i) => ({
        name: a.filename,
        size: fileSize(a.size),
        href: attachmentAt(email, String(i)) ? `/board/original/attachment?${query}&n=${i}` : null,
      })),
    });
  });

  /** An email attachment as a file the board can show: fetched from Gmail as it's asked for, never copied to storage. */
  function attachmentSource(email: EmailMessage, a: EmailAttachmentInfo, screen: string): FileSource {
    return { id: `${email.id}:${a.attachmentId}`, kind: viewableKind(a.mimeType)!, load: () => fetchViewable(email, a, screen) };
  }

  async function fetchViewable(email: EmailMessage, a: EmailAttachmentInfo, screen: string): Promise<ViewableBytes> {
    let bytes: Uint8Array;
    try {
      bytes = await gmail!.getAttachment(email.id, a.attachmentId);
    } catch (err) {
      log.warn("board.original_failed", { screen, error: errorKind(err) });
      return { ok: false, status: 503, message: UNREACHABLE };
    }
    return checkViewable(bytes, viewableKind(a.mimeType), screen);
  }

  /**
   * Only an image or PDF whose first bytes say it's what it claims to be is
   * served, so an HTML or SVG file (which could run script) never is.
   */
  function checkViewable(bytes: Uint8Array, declared: "image" | "pdf" | null, screen: string): ViewableBytes {
    const type = sniffViewable(bytes);
    if (!type || kindOf(type) !== declared || bytes.length > ATTACHMENT_MAX_BYTES) {
      log.warn("board.original_refused", { screen, declared: declared ?? "other", found: type ?? "other" });
      return { ok: false, status: 415, message: CANT_SHOW };
    }
    return { ok: true, bytes, type };
  }

  /** The file's checked bytes, kept in memory for a few minutes. */
  function fileBytes(src: FileSource): Promise<ViewableBytes> {
    return originals.remember(`file:${src.id}`, src.load, (f) => (f.ok ? f.bytes.length : 0), (f) => f.ok);
  }

  /**
   * One file on a page with a way back (the wall screen has no browser Back
   * button). An image is shown as it is. A PDF is drawn one page at a time
   * (?p=, from 1) with Previous and Next: the Elo's WebView can't show a PDF.
   */
  async function fileView(
    c: Context<BoardEnv>,
    src: FileSource,
    o: { name: string; backHref?: string; boardHref: string; selfHref: string; fileHref: string; pageHref: string },
  ) {
    const shell = { name: o.name, backHref: o.backHref, boardHref: o.boardHref, night: await boardIsDark(), nonce: c.get("nonce") };
    if (src.kind === "image") return html(c, <AttachmentPage {...shell} image={{ src: o.fileHref }} />);
    const p = c.req.query("p") ?? "1";
    if (!/^\d{1,3}$/.test(p) || Number(p) < 1) return c.redirect(o.selfHref, 303);
    const page = Number(p);
    // The page around the picture goes at once; the picture follows from the page route,
    // drawn while a spinner shows. What's known already (from drawing a page before) is used.
    const known = await originals.peek<PdfInfo>(`pdf:${src.id}`);
    if (known === "refused") return html(c, <AttachmentPage {...shell} message={CANT_SHOW} />, 415);
    if (known === "unreadable") return html(c, <AttachmentPage {...shell} message="This PDF couldn't be shown on the board." />, 415);
    if (known && page > known.pages) return c.redirect(o.selfHref, 303);
    const drawn = await originals.peek<PdfPageResult>(`pdf:${src.id}:${page}`);
    const size = drawn && "image" in drawn ? { width: drawn.width, height: drawn.height } : {};
    const pageHref = (to: number) => `${o.selfHref}&p=${to}`;
    const imageHref = (to: number) => `${o.pageHref}&p=${to}`;
    const hasNext = known ? page < known.pages : true;
    return html(
      c,
      <AttachmentPage
        {...shell}
        image={{ src: imageHref(page), ...size }}
        pager={{
          page,
          pages: known ? known.pages : null,
          totalPages: known ? known.totalPages : null,
          prevHref: page > 1 ? pageHref(page - 1) : null,
          nextHref: hasNext ? pageHref(page + 1) : null,
          nextImage: hasNext ? imageHref(page + 1) : null,
        }}
      />,
    );
  }

  /**
   * One page of a PDF, drawn as a picture, for the page fileView sends
   * first. The file and the drawn page are kept for a few minutes
   * (OriginalCache), so the next page, which the board asks for ahead once
   * this one is showing, is ready when Next is tapped.
   */
  async function pdfPageResponse(c: Context<BoardEnv>, src: FileSource, screen: string) {
    const p = c.req.query("p") ?? "";
    if (src.kind !== "pdf" || !/^\d{1,3}$/.test(p)) return c.text("Not found", 404);
    const infoKey = `pdf:${src.id}`;
    const started = Date.now();
    let fresh = false;
    const drawn = await originals.remember<PdfPageResult | Unviewable>(
      `${infoKey}:${p}`,
      async () => {
        fresh = true;
        const file = await fileBytes(src);
        if (!file.ok) return file;
        return renderPdfPage(file.bytes, Number(p));
      },
      (d) => ("image" in d ? d.image.length : 64),
      // A service not answering, or a file not found, is tried again next time; anything about the file itself is kept.
      (d) => !("ok" in d) || d.status === 415,
    );
    if ("ok" in drawn) {
      if (drawn.status === 415) await originals.remember<PdfInfo>(infoKey, async () => "refused", () => 64);
      return c.text(drawn.message, drawn.status);
    }
    if ("outcome" in drawn) {
      if (fresh) log.warn("board.pdf_page", { screen, outcome: drawn.outcome, ms: Date.now() - started });
      if (drawn.outcome === "unreadable") {
        await originals.remember<PdfInfo>(infoKey, async () => "unreadable", () => 64);
        return c.text("This PDF couldn't be shown on the board.", 415);
      }
      await originals.remember<PdfInfo>(infoKey, async () => ({ pages: drawn.pages, totalPages: drawn.pages }), () => 64);
      return c.text("Not found", 404);
    }
    await originals.remember<PdfInfo>(infoKey, async () => ({ pages: drawn.pages, totalPages: drawn.totalPages }), () => 64);
    if (fresh) log.info("board.pdf_page", { screen, outcome: "drawn", pages: drawn.totalPages, bytes: drawn.image.length, ms: Date.now() - started });
    c.header("Content-Type", drawn.type);
    c.header("Content-Disposition", `inline; filename="page.${drawn.type.split("/")[1]}"`);
    return c.body(drawn.image as Uint8Array<ArrayBuffer>);
  }

  /**
   * The file itself: the image an image page shows, or a PDF as it is (for
   * a screen that can show one). Only images and PDFs, checked by their
   * first bytes, so an HTML or SVG file is never served from the board's address.
   */
  async function fileResponse(c: Context<BoardEnv>, src: FileSource) {
    const file = await fileBytes(src);
    if (!file.ok) return c.text(file.message, file.status);
    c.header("Content-Type", file.type);
    // Any name stays out of the header: only the kind of file, which the board chose.
    c.header("Content-Disposition", `inline; filename="attachment.${file.type.split("/")[1]}"`);
    return c.body(file.bytes as Uint8Array<ArrayBuffer>);
  }

  /** An email's attachment, from the item the board sent, by position in that message; or the response to send instead. */
  async function attachmentOf(c: Context<BoardEnv>) {
    const found = await originalOf(c);
    if (!found || !gmail) return { response: c.text("Not found", 404) };
    const screen = c.get("session").name;
    const email = await readEmail(found.emailId, screen);
    if (email === "gone") return { response: c.text("This email is no longer in Gmail.", 404) };
    if (email === "unavailable") return { response: c.text(UNREACHABLE, 503) };
    const a = attachmentAt(email, c.req.query("n"));
    if (!a) return { response: c.text("Not found", 404) };
    return { src: attachmentSource(email, a, screen), screen };
  }

  route.get("/original/attachment", async (c) => {
    const found = await originalOf(c);
    if (!found || !gmail) return c.redirect("/board?msg=not-found", 303);
    const screen = c.get("session").name;
    const email = await readEmail(found.emailId, screen);
    if (typeof email === "string") return c.redirect(`/board/original?${found.query}`, 303);
    const n = c.req.query("n") ?? "";
    const a = attachmentAt(email, n);
    if (!a) return c.redirect(`/board/original?${found.query}`, 303);
    return fileView(c, attachmentSource(email, a, screen), {
      name: a.filename,
      backHref: `/board/original?${found.query}`,
      boardHref: `/board${found.q.back}`,
      selfHref: `/board/original/attachment?${found.query}&n=${n}`,
      fileHref: `/board/original/file?${found.query}&n=${n}`,
      pageHref: `/board/original/page?${found.query}&n=${n}`,
    });
  });

  route.get("/original/page", async (c) => {
    const found = await attachmentOf(c);
    return found.src ? pdfPageResponse(c, found.src, found.screen) : found.response;
  });

  route.get("/original/file", async (c) => {
    const found = await attachmentOf(c);
    return found.src ? fileResponse(c, found.src) : found.response;
  });

  // ---- The shared PDF or image an item came from (#199) ----

  /**
   * The item the board sent and the kept file it came from. The key is read
   * from the item's own notes or description, never from the request, so no
   * other file can be asked for. Null if there's no such item.
   */
  async function sharedOf(c: Context<BoardEnv>) {
    const q = itemQuery(c);
    const item = q ? findItem(await data.get(), q.kind, q.id) : undefined;
    if (!q || !item || !item.sharedFile || item.project === "Shopping" || !sharedFiles) return null;
    const query = `kind=${q.kind}&id=${encodeURIComponent(q.id)}&back=${encodeURIComponent(q.back)}`;
    const { key, kind } = item.sharedFile;
    const screen = c.get("session").name;
    const src: FileSource = {
      id: `shared:${key}`,
      kind,
      load: async () => {
        let bytes: Uint8Array | null;
        try {
          bytes = await sharedFiles.get(key);
        } catch (err) {
          log.warn("board.shared_failed", { screen, error: errorKind(err) });
          return { ok: false, status: 503, message: "The file couldn't be fetched. Please try again in a minute." };
        }
        if (!bytes) return { ok: false, status: 404, message: SHARED_GONE };
        return checkViewable(bytes, kind, screen);
      },
    };
    return { q, item, src, query, screen };
  }

  route.get("/original/shared", async (c) => {
    const found = await sharedOf(c);
    if (!found) return c.redirect("/board?msg=not-found", 303);
    const { q, item, src, query, screen } = found;
    log.info("board.original_shared", { screen, kind: q.kind, file: src.kind });
    const boardHref = `/board${q.back}`;
    // A file that's gone (kept 90 days after its items) says so, rather than a broken picture.
    const file = await fileBytes(src);
    if (!file.ok && file.status !== 415) {
      return html(c, <AttachmentPage name={item.title} boardHref={boardHref} night={await boardIsDark()} message={file.message} />, file.status);
    }
    return fileView(c, src, {
      name: `${originalFileLabel(src.kind)}: ${item.title}`,
      boardHref,
      selfHref: `/board/original/shared?${query}`,
      fileHref: `/board/original/shared/file?${query}`,
      pageHref: `/board/original/shared/page?${query}`,
    });
  });

  route.get("/original/shared/page", async (c) => {
    const found = await sharedOf(c);
    return found ? pdfPageResponse(c, found.src, found.screen) : c.text("Not found", 404);
  });

  route.get("/original/shared/file", async (c) => {
    const found = await sharedOf(c);
    return found ? fileResponse(c, found.src) : c.text("Not found", 404);
  });

  route.get("/note", async (c) => {
    const q = itemQuery(c);
    const item = q ? findItem(await data.get(), q.kind, q.id) : undefined;
    if (!q || !item) return c.redirect("/board?msg=not-found", 303);
    return html(c, <NotePage csrf={c.get("session").csrf} kind={q.kind} id={q.id} title={item.title} back={q.back} max={NOTE_MAX} />);
  });

  route.get("/claim", async (c) => {
    const q = itemQuery(c);
    const item = q && q.kind === "task" ? findItem(await data.get(), "task", q.id) : undefined;
    if (!q || !item || people.length === 0) return c.redirect("/board?msg=not-found", 303);
    return html(c, <ClaimPage csrf={c.get("session").csrf} id={q.id} title={item.title} back={q.back} people={people} current={item.assignee} />);
  });

  route.get("/about", async (c) => {
    const q = itemQuery(c);
    const item = q && q.kind === "event" ? findItem(await data.get(), "event", q.id) : undefined;
    const household = await householdNames();
    if (!q || !item || household.length === 0) return c.redirect("/board?msg=not-found", 303);
    return html(c, 
      <AboutPage csrf={c.get("session").csrf} id={q.id} title={item.title} back={q.back} names={household} current={aboutNamesOf(item.about)} />,
    );
  });

  route.get("/move", async (c) => {
    const q = itemQuery(c);
    const item = q && q.kind === "task" ? findItem(await data.get(), "task", q.id) : undefined;
    if (!q || !item) return c.redirect("/board?msg=not-found", 303);
    if (!item.project || !isMoveProject(item.project)) return c.redirect(`/board${q.back}?msg=not-allowed`, 303);
    return html(c, <MovePage csrf={c.get("session").csrf} id={q.id} title={item.title} back={q.back} current={item.project} projects={MOVE_PROJECTS} />);
  });

  /** Making a task into an event, or an event into a task (#162): the form, or why this one can't be. */
  route.get("/convert", async (c) => {
    const q = itemQuery(c);
    if (!q) return c.redirect("/board?msg=not-found", 303);
    const r = await actions.convert.start(q.kind, q.id);
    if (r.outcome !== "done" || !r.start) return c.redirect(`/board${q.back}?msg=${r.message ?? r.outcome}`, 303);
    const { start } = r;
    return html(c, 
      <ConvertPage csrf={c.get("session").csrf} kind={q.kind} id={q.id} title={start.title} back={q.back} date={start.date} startTime={start.startTime} projects={start.projects} />,
    );
  });

  /** Convert's Preview, Convert itself and its Undo, from plain forms. */
  async function convertForm(c: Context<BoardEnv>, action: ConvertAction, body: Record<string, unknown>, back: string, y: string) {
    const session = c.get("session");
    const kind = text(body.kind);
    const id = text(body.id);
    if ((kind !== "task" && kind !== "event") || !ID.test(id)) return c.text("Invalid request", 400);
    const input: ConvertInput = {
      date: text(body.date).slice(0, 20),
      startTime: text(body.startTime).slice(0, 10),
      endTime: text(body.endTime).slice(0, 10),
      project: text(body.project).slice(0, 20),
    };

    if (action === "convert-preview") {
      const r = await actions.convert.preview(kind, id, input);
      if (r.outcome === "done" && r.preview) {
        const { preview } = r;
        const sent = Object.fromEntries(Object.entries(preview.input).filter((e): e is [string, string] => typeof e[1] === "string"));
        return html(c, 
          <ConvertPreviewPage
            csrf={session.csrf} kind={kind} id={id} title={r.title ?? ""} back={back}
            stamp={preview.stamp} lines={preview.lines} original={preview.original} input={sent}
          />,
        );
      }
      if (r.message === "convert-when" || r.message === "convert-project") {
        // Back to the form, with what was typed and why.
        const again = await actions.convert.start(kind, id);
        if (again.outcome === "done" && again.start) {
          return html(c, 
            <ConvertPage
              csrf={session.csrf} kind={kind} id={id} title={again.start.title} back={back}
              date={input.date || null} startTime={input.startTime || null} endTime={input.endTime || null}
              projects={again.start.projects} reason={MESSAGES[r.message]}
            />,
            422,
          );
        }
      }
      return c.redirect(`/board${back}?msg=${r.message ?? r.outcome}${y}`, 303);
    }

    if (action === "convert") {
      const stamp = text(body.stamp);
      if (!STAMP.test(stamp)) return c.text("Invalid request", 400);
      const r = await actions.convert.apply(kind, id, input, stamp, session.name);
      if (r.outcome === "done" && r.to) {
        return c.redirect(`/board${back}?msg=converted-${r.to.kind}&unconvert=${encodeURIComponent(r.to.id)}&kind=${r.to.kind}${y}`, 303);
      }
      return c.redirect(`/board${back}?msg=${r.message ?? r.outcome}${y}`, 303);
    }

    const r = await actions.convert.undo(kind, id);
    return c.redirect(`/board${back}?msg=${r.outcome === "stale" ? "convert-stale" : r.outcome}${y}`, 303);
  }

  route.get("/change", async (c) => {
    const q = itemQuery(c);
    const item = q ? findItem(await data.get(), q.kind, q.id) : undefined;
    if (!q || !item) return c.redirect("/board?msg=not-found", 303);
    if (!changes || item.project === "Shopping") return c.redirect(`/board${q.back}?msg=not-allowed`, 303);
    return html(c, 
      <ChangePage csrf={c.get("session").csrf} kind={q.kind} id={q.id} title={item.title} back={q.back} max={CHANGE_TEXT_MAX} placeholder={CHANGE_PLACEHOLDER} />,
    );
  });

  /** A change from a plain form: the preview page, Apply's redirect, or Undo's. */
  async function changeForm(c: Context<BoardEnv>, action: ChangeAction, body: Record<string, unknown>, back: string, y: string) {
    const session = c.get("session");
    const kind = text(body.kind) === "event" ? "event" : "task";
    const id = text(body.id);
    if (!changes) return c.redirect(`/board${back}?msg=not-allowed${y}`, 303);
    if (!ID.test(id)) return c.text("Invalid request", 400);

    if (action === "change-preview") {
      const typed = text(body.text).trim();
      const item = findItem(await data.get(), kind, id);
      if (!item) return c.redirect(`/board${back}?msg=not-found`, 303);
      const page = (reason: string) =>
        html(c, 
          <ChangePage
            csrf={session.csrf}
            kind={kind}
            id={id}
            title={item.title}
            back={back}
            max={CHANGE_TEXT_MAX}
            placeholder={CHANGE_PLACEHOLDER}
            text={typed.slice(0, CHANGE_TEXT_MAX)}
            reason={reason}
          />,
        );
      if (!typed || typed.length > CHANGE_TEXT_MAX) return page(MESSAGES.invalid!);
      const result = await changes.preview(kind, id, typed, session.name, session.key);
      if (result.outcome === "done") {
        return html(c, 
          <ChangePreviewPage
            csrf={session.csrf}
            kind={kind}
            id={id}
            title={item.title}
            back={back}
            token={result.preview.token}
            lines={result.preview.lines}
            also={result.preview.also}
          />,
        );
      }
      return page(result.outcome === "not-understood" ? result.reason : (MESSAGES[result.outcome] ?? MESSAGES.failed!));
    }

    const result = action === "change-apply" ? await changes.apply(id, session.name) : await changes.undo(id, session.name);
    if (action === "change-apply" && result.outcome === "done" && result.token) {
      return c.redirect(`/board${back}?msg=changed&changeundo=${encodeURIComponent(result.token)}${y}`, 303);
    }
    return c.redirect(`/board${back}?msg=${result.outcome}${y}`, 303);
  }

  /** Apply change or Ignore on a suggestion's Inbox row. */
  async function suggestion(action: SuggestionAction, records: string[], screen: string): Promise<SuggestionResult> {
    if (action === "suggestion-ignore") return { outcome: await actions.ignoreSuggestion(records) };
    if (!changes) return { outcome: "not-allowed" };
    return changes.applySuggestion(records, screen);
  }

  route.post("/shopping/add", async (c) => {
    const form = await c.req.parseBody();
    const title = text(form.title).replace(/\s+/g, " ").trim();
    if (!title || title.length > SHOPPING_MAX) return c.redirect("/board/shopping?msg=invalid", 303);
    const { outcome } = await actions.addShopping(title, c.get("session").name);
    // Add again from "Recently bought" stays in that view.
    const bought = text(form.bought) === "1" ? "&bought=1" : "";
    return c.redirect(`/board/shopping?msg=${outcome === "done" ? "added" : outcome}${bought}`, 303);
  });

  // ---- Adding by typing a sentence (Home's box) ----

  route.get("/voice-add", (c) => {
    if (!capture) return c.redirect("/board?msg=not-allowed", 303);
    return html(c, <AddTextPage csrf={c.get("session").csrf} max={ADD_TEXT_MAX} placeholder={ADD_PLACEHOLDER} />);
  });

  /**
   * One add from Home's box, for the form and the JSON route alike: the
   * checks, the limit, the capture and the log line. The words are never logged.
   */
  async function addByText(session: ValidSession, raw: string, place: "home" | "shopping" = "home"): Promise<AddResult> {
    const typed = raw.replace(/\s+/g, " ").trim();
    if (!capture) return { kind: "not-allowed", typed };
    if (!typed || typed.length > ADD_TEXT_MAX) return { kind: "invalid", typed };
    if (addLimiter.hit(session.key) > 0) {
      log.warn("board.voice_add", { screen: session.name, outcome: "too-many" });
      return { kind: "too-many", typed };
    }
    let outcome: CaptureOutcome;
    try {
      outcome = await capture({ text: typed, from: session.name, source: "board" });
    } catch (err) {
      log.error("board.voice_add", { screen: session.name, outcome: "failed", error: errorKind(err) });
      return { kind: "failed", typed };
    }
    // A change heard in the words (#80): previewed, never written here. Home only.
    const heard: HeardResult | null = !outcome.heardChange
      ? null
      : place === "shopping"
        ? { outcome: "not-understood", reason: HEARD_MESSAGES["from-home"] }
        : changes
          ? await changes.previewHeard(outcome.heardChange, session.name)
          : { outcome: "not-understood", reason: MESSAGES["not-allowed"]! };
    const saved = outcome.saved ?? [];
    const changeOnly = heard !== null && saved.length === 0 && !outcome.nothingSaved;
    const result = outcome.heardTooLittle ? "heard-too-little" : outcome.nothingSaved ? "not-saved" : changeOnly ? "change" : "done";
    log.info("board.voice_add", { screen: session.name, outcome: result, ...(heard ? { change: heard.outcome } : {}) });
    // Too little to go on, or nothing could be saved: the words stay, with the reply.
    if (outcome.heardTooLittle) return { kind: "again", typed, summary: outcome.summary };
    if (outcome.nothingSaved) return { kind: "not-saved", typed, summary: outcome.summary };
    if (changeOnly) {
      // Only a change: the words stay unless there's a preview to show.
      if (heard.outcome === "done") return { kind: "done", typed, summary: "", added: [], choices: heard.choices };
      if (heard.outcome === "failed") return { kind: "failed", typed };
      return { kind: "again", typed, summary: heard.reason };
    }
    data.clear();
    // Adds are saved straight away, as always; a change with them waits for Apply.
    return {
      kind: "done",
      typed,
      summary: outcome.summary,
      // What went where, as the board shows it; the IDs are only for Alexa's background captures (#143).
      added: saved.map(({ title, where, date, check }) => ({ title, where, date, check })),
      ...(heard?.outcome === "done" ? { choices: heard.choices } : {}),
      ...(heard?.outcome === "not-understood" ? { reason: heard.reason } : heard?.outcome === "failed" ? { reason: MESSAGES.failed } : {}),
    };
  }

  route.post("/voice-add", async (c) => {
    const session = c.get("session");
    const form = await c.req.parseBody();
    const r = await addByText(session, text(form.text));
    if (r.kind === "not-allowed") return c.redirect("/board?msg=not-allowed", 303);
    if (r.kind === "done" && r.choices?.length === 1) {
      const [only] = r.choices;
      return html(c, 
        <ChangePreviewPage
          csrf={session.csrf} kind={only!.kind} id={only!.id} title={only!.title} back="" token={only!.preview.token}
          lines={only!.preview.lines} also={only!.preview.also} note={r.summary}
        />,
      );
    }
    if (r.kind === "done" && r.choices?.length) return html(c, <HeardChoicesPage csrf={session.csrf} choices={r.choices} note={r.summary} />);
    if (r.kind === "done") return html(c, <AddedPage summary={r.summary} reason={r.reason} />);
    // Back to the box with the words still in it, so nothing typed is lost.
    const [reason, status] = addReply(r);
    return html(c, 
      <AddTextPage csrf={session.csrf} max={ADD_TEXT_MAX} placeholder={ADD_PLACEHOLDER} text={r.typed.slice(0, ADD_TEXT_MAX)} reason={reason} />,
      status,
    );
  });

  // ---- The Calendar and Tasks tabs' add boxes (#144) ----

  /**
   * One preview from a tab's box, for the form and the JSON route alike: the
   * checks, the limit and the preview. Nothing is saved. The words are never logged.
   */
  async function tabAddPreview(session: ValidSession, kind: TabAddKind, raw: string): Promise<{ outcome: ActionOutcome; typed: string; reason?: string; preview?: TabAddPreview }> {
    const typed = raw.replace(/\s+/g, " ").trim();
    if (!tabAdds) return { outcome: "not-allowed", typed };
    if (!typed || typed.length > ADD_TEXT_MAX) return { outcome: "not-understood", typed, reason: MESSAGES.invalid };
    if (addLimiter.hit(session.key) > 0) {
      log.warn("board.tab_add", { step: "preview", kind, outcome: "too-many", screen: session.name });
      return { outcome: "too-many", typed, reason: MESSAGES["too-many-adds"] };
    }
    const r = await tabAdds.preview(kind, typed, session.name);
    if (r.outcome === "done") return { outcome: "done", typed, preview: r.preview };
    return { outcome: r.outcome, typed, reason: r.reason ?? MESSAGES.failed };
  }

  route.post("/tab-add", async (c) => {
    const session = c.get("session");
    const form = await c.req.parseBody();
    const kind = TabAddKindSchema.safeParse(text(form.kind));
    if (!kind.success) return c.text("Invalid request", 400);
    const r = await tabAddPreview(session, kind.data, text(form.text));
    if (r.outcome === "not-allowed") return c.redirect(`/board${TAB_ADD[kind.data].back}?msg=not-allowed`, 303);
    const status = r.outcome === "done" || r.outcome === "not-understood" ? 200 : r.outcome === "too-many" ? 429 : 503;
    return html(c, <TabAddPage csrf={session.csrf} kind={kind.data} text={r.typed.slice(0, ADD_TEXT_MAX)} reason={r.reason} preview={r.preview} />, status);
  });

  route.post("/tab-add/apply", async (c) => {
    const session = c.get("session");
    const form = await c.req.parseBody();
    const kind = TabAddKindSchema.safeParse(text(form.kind));
    const token = text(form.id);
    if (!kind.success || !/^[A-Za-z0-9_-]{1,64}$/.test(token)) return c.text("Invalid request", 400);
    const back = TAB_ADD[kind.data].back;
    if (!tabAdds) return c.redirect(`/board${back}?msg=not-allowed`, 303);
    const r = await tabAdds.apply(token, session.name);
    return c.redirect(`/board${back}?msg=${r.outcome === "done" ? "added" : r.outcome}`, 303);
  });

  route.get("/data", async (c) => c.json(await data.get()));

  route.post("/actions/:action", async (c) => {
    const session = c.get("session");
    const action = c.req.param("action") as ActionName;
    const body = (c.req.header("Content-Type") ?? "").includes("json")
      ? ((await c.req.json().catch(() => ({}))) as Record<string, unknown>)
      : await c.req.parseBody({ all: true });
    // Back to the tab the form was on; anything unexpected goes to Home.
    const back = BACKS.has(text(body.back)) ? text(body.back) : "";
    // Where the page was scrolled to, so it comes back at the same place.
    const y = /^\d{1,6}$/.test(text(body.y)) ? `&y=${text(body.y)}` : "";

    const named = c.req.param("action");
    if (isChangeAction(named) && !wantsJson(c)) return changeForm(c, named, body, back, y);
    if (isConvertAction(named) && !wantsJson(c)) return convertForm(c, named, body, back, y);
    if (isSuggestionAction(named)) {
      const records = text(body.records);
      if (records.length > RECORDS_MAX_CHARS) return wantsJson(c) ? c.json({ error: "Invalid request" }, 400) : c.text("Invalid request", 400);
      const result = await suggestion(named, recordIds(records), session.name);
      if (wantsJson(c)) return c.json({ outcome: result.outcome }, statusFor(result.outcome) as 200);
      if (result.outcome === "done" && result.token) {
        return c.redirect(`/board${back}?msg=changed&changeundo=${encodeURIComponent(result.token)}${y}`, 303);
      }
      const msg = result.message ?? (result.outcome === "done" && named === "suggestion-ignore" ? "ignored" : result.outcome);
      return c.redirect(`/board${back}?msg=${msg}${y}`, 303);
    }
    if (isInboxAction(named)) {
      const records = text(body.records);
      if (records.length > RECORDS_MAX_CHARS) return wantsJson(c) ? c.json({ error: "Invalid request" }, 400) : c.text("Invalid request", 400);
      const outcome = await actions.markSeen(recordIds(records), session.name, named);
      if (wantsJson(c)) return c.json({ outcome }, statusFor(outcome) as 200);
      return c.redirect(`/board${back}?msg=${outcome === "done" ? "seen" : outcome}${y}`, 303);
    }

    const kind = text(body.kind);
    const id = text(body.id);
    const input: ActionInput = {};
    if (action === "note") {
      const note = text(body.text).trim();
      if (note && note.length <= NOTE_MAX) input.text = note;
    }
    if (action === "claim") {
      const name = text(body.name);
      if (text(body.release) === "1") input.release = true;
      else if (people.includes(name)) input.name = name;
    }
    if (action === "about") {
      const asked = Array.isArray(body.names) ? body.names.map(text) : text(body.names) ? [text(body.names)] : [];
      const picked = pickNames(asked, await householdNames());
      if (!picked) return wantsJson(c) ? c.json({ error: "Invalid request" }, 400) : c.text("Invalid request", 400);
      input.names = picked;
    }
    if (action === "move") {
      const project = text(body.project);
      if (!isMoveProject(project)) return c.text("Invalid request", 400);
      input.project = project;
    }
    const missingInput = (action === "note" && !input.text) || (action === "claim" && !input.name && !input.release);
    if (!ACTIONS.includes(action) || (kind !== "task" && kind !== "event") || !ID.test(id) || missingInput) {
      return wantsJson(c) ? c.json({ error: "Invalid request" }, 400) : c.text("Invalid request", 400);
    }

    const outcome = await actions.run(action, kind, id, session.name, input);
    if (wantsJson(c)) return c.json({ outcome }, statusFor(outcome) as 200);
    if (action === "delete" && outcome === "done") {
      return c.redirect(`/board${back}?msg=deleted&restore=${encodeURIComponent(id)}${y}`, 303);
    }
    // Keep in the Inbox: "Kept.", with an Undo for 10 minutes.
    if (action === "confirm" && outcome === "done" && text(body.from) === "inbox") {
      return c.redirect(`/board${back}?msg=kept&unconfirm=${encodeURIComponent(id)}&kind=${kind}${y}`, 303);
    }
    if (action === "dismiss" && outcome === "done") {
      return c.redirect(`/board${back}?msg=removed&undismiss=${encodeURIComponent(id)}&kind=${kind}${y}`, 303);
    }
    if (action === "about" && outcome === "done") {
      return c.redirect(`/board${back}?msg=about&unabout=${encodeURIComponent(id)}${y}`, 303);
    }
    if (action === "move" && outcome === "done" && input.project) {
      return c.redirect(`/board${back}?msg=moved-${input.project.toLowerCase()}&unmove=${encodeURIComponent(id)}${y}`, 303);
    }
    const undo = action === "complete" && outcome === "done" ? `&undo=${encodeURIComponent(id)}` : "";
    const msg = action === "unabout" && outcome === "stale" ? "about-stale" : action === "unmove" && outcome === "stale" ? "move-stale" : outcome;
    return c.redirect(`/board${back}?msg=${msg}${undo}${y}`, 303);
  });

  // ---- JSON actions, for the islands ----

  route.post("/api/actions/:action", async (c) => {
    const session = c.get("session");
    const reply = (outcome: ActionOutcome, extra: Partial<ApiResult> = {}) =>
      c.json({ ok: outcome === "done" || outcome === "nothing-to-do" || outcome === "already-done", outcome, ...extra } satisfies ApiResult, statusFor(outcome) as 200);
    const invalid = () => c.json({ ok: false, outcome: "invalid" }, 400);

    // Only the header: a plain form can't set it, so this can't be reached from a form on another site.
    if (!c.req.header("X-CSRF-Token")) return c.json({ ok: false, outcome: "forbidden" }, 403);
    if (!(c.req.header("Content-Type") ?? "").includes("application/json")) return invalid();
    const body: unknown = await c.req.json().catch(() => null);

    const action = c.req.param("action");
    if (isChangeAction(action)) {
      if (!changes) return reply("not-allowed");
      if (action === "change-preview") {
        const parsed = ApiChangePreview.safeParse(body);
        if (!parsed.success) return invalid();
        const result = await changes.preview(parsed.data.kind, parsed.data.id, parsed.data.text, session.name, session.key);
        if (result.outcome === "done") return reply("done", { preview: result.preview });
        if (result.outcome === "not-understood") return reply(result.outcome, { reason: result.reason });
        return reply(result.outcome);
      }
      const parsed = ApiChangeToken.safeParse(body);
      if (!parsed.success) return invalid();
      if (action === "change-undo") return reply((await changes.undo(parsed.data.id, session.name)).outcome);
      const result = await changes.apply(parsed.data.id, session.name);
      return reply(result.outcome, result.token ? { undo: { action: "change-undo", id: result.token } } : {});
    }
    if (action === "convert-start" || isConvertAction(action)) {
      const parsed = ApiConvert.safeParse(body);
      if (!parsed.success) return invalid();
      const { kind, id, stamp, ...input } = parsed.data;
      const why = (r: { message?: string }) => (r.message ? { reason: MESSAGES[r.message] } : {});
      if (action === "convert-start") {
        const r = await actions.convert.start(kind, id);
        if (r.outcome !== "done" || !r.start) return reply(r.outcome, why(r));
        return reply("done", { convertStart: { date: r.start.date, startTime: r.start.startTime, projects: r.start.projects } });
      }
      if (action === "convert-preview") {
        const r = await actions.convert.preview(kind, id, input);
        if (r.outcome !== "done" || !r.preview) return reply(r.outcome, why(r));
        const sent = Object.fromEntries(Object.entries(r.preview.input).filter((e): e is [string, string] => typeof e[1] === "string"));
        return reply("done", { convertPreview: { lines: r.preview.lines, original: r.preview.original, stamp: r.preview.stamp, input: sent } });
      }
      if (action === "convert") {
        if (!stamp) return invalid();
        const r = await actions.convert.apply(kind, id, input, stamp, session.name);
        if (r.outcome !== "done" || !r.to) return reply(r.outcome, why(r));
        return reply("done", { id: r.to.id, undo: { action: "unconvert", id: r.to.id, kind: r.to.kind } });
      }
      const r = await actions.convert.undo(kind, id);
      return reply(r.outcome, r.outcome === "stale" ? { reason: MESSAGES["convert-stale"] } : {});
    }
    if (isSuggestionAction(action)) {
      const parsed = ApiSeen.safeParse(body);
      if (!parsed.success) return invalid();
      const result = await suggestion(action, recordIds(parsed.data.records), session.name);
      return reply(result.outcome, {
        ...(result.token ? { undo: { action: "change-undo" as const, id: result.token, kind: "event" as const } } : {}),
        ...(result.message ? { reason: MESSAGES[result.message] } : {}),
      });
    }
    if (isInboxAction(action)) {
      const parsed = ApiSeen.safeParse(body);
      if (!parsed.success) return invalid();
      return reply(await actions.markSeen(recordIds(parsed.data.records), session.name, action));
    }
    if (action === "voice-add") {
      const parsed = ApiVoiceAdd.safeParse(body);
      if (!parsed.success) return invalid();
      const r = await addByText(session, parsed.data.text, parsed.data.place);
      if (r.kind === "done") {
        return reply("done", { added: r.added, ...(r.choices ? { choices: r.choices } : {}), ...(r.reason ? { reason: r.reason } : {}) });
      }
      if (r.kind === "not-allowed") return reply("not-allowed");
      if (r.kind === "invalid") return invalid();
      const [reason] = addReply(r);
      const outcome: ActionOutcome = r.kind === "too-many" ? "too-many" : r.kind === "again" ? "not-understood" : "failed";
      return reply(outcome, { reason });
    }
    if (action === "tab-add-preview") {
      const parsed = ApiTabAddPreview.safeParse(body);
      if (!parsed.success) return invalid();
      const r = await tabAddPreview(session, parsed.data.kind, parsed.data.text);
      if (r.outcome === "done") return reply("done", { tabAdd: r.preview });
      return reply(r.outcome, r.reason ? { reason: r.reason } : {});
    }
    if (action === "tab-add-apply") {
      const parsed = ApiTabAddApply.safeParse(body);
      if (!parsed.success) return invalid();
      if (!tabAdds) return reply("not-allowed");
      const r = await tabAdds.apply(parsed.data.id, session.name);
      return reply(r.outcome, { ...(r.added ? { added: r.added } : {}), ...(r.reason ? { reason: r.reason } : {}) });
    }
    if (action === "add") {
      const parsed = ApiAdd.safeParse(body);
      if (!parsed.success) return invalid();
      const { outcome, id } = await actions.addShopping(parsed.data.title, session.name);
      return reply(outcome, id ? { id } : {});
    }

    const name = ApiActionName.safeParse(action);
    const parsed = ApiItem.safeParse(body);
    if (!name.success || !parsed.success) return invalid();
    const { kind, id, text: note, name: who, release, names, project } = parsed.data;
    const input: ActionInput = {};
    if (name.data === "note") {
      if (!note) return invalid();
      input.text = note;
    }
    if (name.data === "claim") {
      if (release) {
        if (who) return invalid();
        input.release = true;
      } else {
        if (!who || !people.includes(who)) return invalid();
        input.name = who;
      }
    }

    if (name.data === "about") {
      if (names === undefined) return invalid();
      const picked = pickNames(names.split(",").filter((n) => n.trim()), await householdNames());
      if (!picked) return invalid();
      input.names = picked;
    }

    if (name.data === "move") {
      if (!project) return invalid();
      input.project = project;
    }

    const result = await actions.runWithResult(name.data, kind, id, session.name, input);
    const { outcome } = result;
    if (outcome === "done" && name.data === "complete") return reply(outcome, { undo: { action: "undo", id } });
    if (outcome === "done" && name.data === "confirm") return reply(outcome, { undo: { action: "unconfirm", id, kind } });
    if (outcome === "done" && name.data === "dismiss") return reply(outcome, { undo: { action: "undismiss", id, kind } });
    if (outcome === "done" && name.data === "about") return reply(outcome, { undo: { action: "unabout", id, kind: "event" } });
    if (outcome === "done" && name.data === "move") return reply(outcome, { undo: { action: "unmove", id, kind: "task" } });
    if (outcome === "done" && name.data === "delete") return reply(outcome, { undo: { action: "restore", id } });
    // restore: the Shopping item comes back as a new task, so say its new ID.
    return reply(outcome, result.id ? { id: result.id } : {});
  });

  // ---- The mic: a recording in, the words heard out (#78) ----

  route.post(
    "/api/transcribe",
    bodyLimit({
      maxSize: AUDIO_MAX_BYTES,
      onError: (c) => {
        log.warn("board.transcribe", { screen: c.get("session").name, outcome: "too-large" });
        return c.json({ ok: false, text: "" } satisfies TranscribeResult, 413);
      },
    }),
    async (c) => {
      const session = c.get("session");
      const answer = (status: 200 | 400 | 403 | 415 | 429 | 503, text = "") =>
        c.json({ ok: status === 200, text } satisfies TranscribeResult, status);
      // Only the header: a plain form can't set it (or send audio).
      if (!c.req.header("X-CSRF-Token")) return answer(403);
      if (!speech) return answer(503);
      if (!/^audio\/webm\s*(;|$)/i.test(c.req.header("Content-Type") ?? "")) return answer(415);
      if (transcribeLimiter.hit(session.key) > 0) {
        log.warn("board.transcribe", { screen: session.name, outcome: "too-many" });
        return answer(429);
      }
      // Held in memory for this request only, and dropped with it.
      const audio = new Uint8Array(await c.req.arrayBuffer());
      if (audio.byteLength === 0) return answer(400);
      const started = Date.now();
      try {
        const text = await speech.transcribe(audio, { signal: c.req.raw.signal });
        const words = text ? text.split(" ").length : 0;
        log.info("board.transcribe", { screen: session.name, outcome: words ? "done" : "nothing-heard", bytes: audio.byteLength, words, ms: Date.now() - started });
        return answer(200, text.slice(0, ADD_TEXT_MAX));
      } catch (err) {
        log.error("board.transcribe", {
          screen: session.name,
          outcome: "failed",
          bytes: audio.byteLength,
          ms: Date.now() - started,
          error: errorKind(err),
          reason: err instanceof SpeechError ? err.reason : undefined,
        });
        return answer(503);
      }
    },
  );

  // ---- Managing screens: a fresh code every time ----

  route.get("/admin", (c) => html(c, <AdminCodePage csrf={c.get("session").csrf} entered="" />));

  route.post("/admin", async (c) => {
    const session = c.get("session");
    const form = await c.req.parseBody();
    const key = text(form.key);
    const entered = press(text(form.entered), key);
    if (!(/^\d$/.test(key) && entered.length === 6)) {
      return html(c, <AdminCodePage csrf={session.csrf} entered={entered} />);
    }
    const result = await auth.admin(entered, session);
    if (!result.ok) {
      if (result.reason === "locked") return c.html(<LockedPage waitMinutes={result.waitMinutes} />, 429);
      return html(c, <AdminCodePage csrf={session.csrf} entered="" wrong />, 401);
    }
    const screens = (await auth.listScreens(result.grant, session)) ?? [];
    const connections = (await auth.listConnections(result.grant, session)) ?? [];
    return html(c, <AdminListPage csrf={session.csrf} grant={result.grant} screens={screens} connections={connections} />);
  });

  route.post("/admin/revoke", async (c) => {
    const session = c.get("session");
    const form = await c.req.parseBody();
    const grant = text(form.grant);
    const outcome = await auth.revoke(grant, session, text(form.target));
    if (outcome === "no-grant") return html(c, <AdminCodePage csrf={session.csrf} entered="" />, 403);
    if (text(form.target) === session.key) return c.redirect("/board/login", 303);
    const screens = (await auth.listScreens(grant, session)) ?? [];
    const connections = (await auth.listConnections(grant, session)) ?? [];
    const what = text(form.target).startsWith(CONNECTION_PREFIX) ? "assistant" : "screen";
    return html(c, 
      <AdminListPage
        csrf={session.csrf}
        grant={grant}
        screens={screens}
        connections={connections}
        message={outcome === "revoked" ? `Revoked. That ${what} is signed out now.` : `That ${what} was already gone.`}
      />,
    );
  });

  return route;
}
