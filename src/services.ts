import { ACTIVITY_OBJECT, ActivityFileSchema, ActivityLog, emptyActivity } from "./activity/log.js";
import { AlexaVerifier } from "./alexa/verify.js";
import { googleIdTokenVerifier } from "./auth/oidc.js";
import { RateLimiter } from "./auth/rateLimit.js";
import { OAuthService } from "./auth/oauth.js";
import { voiceTokenVerifier } from "./auth/voiceTokens.js";
import {
  CaptureLater,
  CHAT_BACKGROUND_BUDGET_MS,
  CHAT_BUDGET_MS,
  CHAT_HAND_OFF_AFTER_MS,
  HAND_OFF_AFTER_MS,
  QUICK_CHECK_BY_MS,
} from "./capture/later.js";
import { CaptureService } from "./capture/service.js";
import type { Source } from "./domain/types.js";
import { BoardActions } from "./board/actions.js";
import { BoardAuth } from "./board/auth.js";
import { BoardChanges, CHANGE_PREVIEWS_PER_HOUR } from "./board/change.js";
import { TabAdds } from "./board/tabAdd.js";
import { BoardDataService } from "./board/data.js";
import { loadIslands } from "./board/islandsAsset.js";
import { BOARD_STATE_OBJECT, boardExtras, BoardStateSchema, BoardStateService, emptyBoardState } from "./board/state.js";
import { base32Decode } from "./board/totp.js";
import {
  missingAlexaSettings,
  missingBoardSettings,
  missingCaptureLaterSettings,
  missingCaptureSettings,
  missingEmailJobSettings,
  missingMcpSettings,
  missingVoiceSettings,
  publicUrl,
  type Config,
} from "./config.js";
import { EmailJob } from "./email/job.js";
import { ClaudeEmailExtractor } from "./integrations/claudeEmail.js";
import { ClaudeShareExtractor } from "./integrations/claudeShare.js";
import { CloudTasksQueue } from "./integrations/cloudTasks.js";
import { GcsHeartbeatStore, GcsJsonObject, GcsLaterStore, GcsProcessedStore, GcsRulesCopyStore, SETTINGS_COPY_OBJECT } from "./integrations/gcsState.js";
import { DelegatedGmailToken, GoogleGmailReader } from "./integrations/gmail.js";
import { anthropicCreateMessage, ClaudeExtractor } from "./integrations/claude.js";
import { ClaudeBoardChange } from "./integrations/claudeBoardChange.js";
import { ClaudeQuickCheck } from "./integrations/claudeQuickCheck.js";
import { googleAccessToken, SCOPES, serviceAccountEmail } from "./integrations/google.js";
import { GoogleCalendarStore } from "./integrations/googleCalendar.js";
import { GoogleDocRulesSource } from "./integrations/googleDocRules.js";
import { settingsSheetReader } from "./integrations/googleSettingsSheet.js";
import { GoogleSpeechToText } from "./integrations/speech.js";
import { TodoistTaskStore } from "./integrations/todoist.js";
import { errorKind, log } from "./log.js";
import type { AppDeps } from "./app.js";
import { mcpResource, resourceMetadataUrl } from "./routes/oauth.js";
import { VOICE_RATE_LIMIT } from "./routes/voice.js";
import { ShareService } from "./share/service.js";
import { GcsSharedFileStore } from "./integrations/gcsSharedFiles.js";

/**
 * Builds the real services from config. Anything whose settings are missing
 * is left out, and its route answers 503 instead of the server failing to start.
 */
export function buildServices(config: Config): AppDeps {
  const shared = buildShared(config);
  // Capture, sharing and the email job also need Claude.
  const withClaude = shared && missingCaptureSettings(config).length === 0 ? shared : null;
  const built = withClaude ? buildCapture(config, withClaude) : null;
  const capture = built?.capture ?? null;
  const later = built?.later ?? null;

  const missingVoice = missingVoiceSettings(config);
  if (missingVoice.length > 0) log.warn("voice.not_configured", { missing: missingVoice.join(", ") });
  const missingAlexa = missingAlexaSettings(config);
  if (missingAlexa.length > 0) log.warn("alexa.not_configured", { missing: missingAlexa.join(", ") });
  const missingJobs = missingEmailJobSettings(config);
  if (missingJobs.length > 0) log.warn("email.not_configured", { missing: missingJobs.join(", ") });
  const missingBoard = missingBoardSettings(config);
  if (missingBoard.length > 0) log.warn("board.not_configured", { missing: missingBoard.join(", ") });

  // One Gmail reader (and token) for the email job and the board's "Original email" page (#198).
  const gmail = config.GMAIL_USER && config.GMAIL_LABELS ? buildGmail(config) : null;

  // One limit per person across /voice, /share, /chat and /mcp.
  const limiter = new RateLimiter(VOICE_RATE_LIMIT.requests, VOICE_RATE_LIMIT.windowMs);
  const phones = missingVoice.length === 0 ? voiceTokenVerifier(config.VOICE_TOKENS!) : null;

  // The board's state and sign-in, shared by the board and the ChatGPT plugin's OAuth (#190).
  const boardAuth = missingBoard.length === 0 ? buildBoardAuth(config) : null;
  const missingMcp = missingMcpSettings(config);
  if (missingMcp.length > 0) log.warn("mcp.not_configured", { missing: missingMcp.join(", ") });
  const baseUrl = publicUrl(config);
  const oauth =
    capture && boardAuth && baseUrl && missingMcp.length === 0
      ? new OAuthService({ ...boardAuth, people: Object.keys(config.VOICE_TOKENS!), resource: mcpResource(baseUrl), log })
      : null;

  return {
    voice: capture && phones ? { verifyToken: phones, capture, limiter } : null,
    chat: capture && phones ? { verifyToken: phones, capture, limiter } : null,
    share: withClaude && phones ? { verifyToken: phones, share: buildShare(config, withClaude), limiter } : null,
    alexa:
      capture && missingAlexa.length === 0
        ? { verifier: new AlexaVerifier({ skillId: config.ALEXA_SKILL_ID! }), capture, later: later ?? undefined }
        : null,
    jobs: withClaude && missingJobs.length === 0 ? buildJobs(config, withClaude, later, gmail!) : null,
    board: shared && boardAuth ? buildBoard(config, shared, boardAuth, Boolean(withClaude), capture, built?.extractor ?? null, gmail) : null,
    mcp:
      capture && oauth && baseUrl
        ? { verifyAccess: (t) => oauth.verifyAccess(t), capture, limiter, resourceMetadataUrl: resourceMetadataUrl(baseUrl) }
        : null,
    oauth: oauth && baseUrl ? { oauth, baseUrl } : null,
  };
}

/** The stores both capture and the email job write to. */
interface Shared {
  tasks: TodoistTaskStore;
  calendar: GoogleCalendarStore;
  rules: GoogleDocRulesSource;
  /** The settings Sheet (#231), shared by the board and the email job (#237). Null without SETTINGS_SHEET_ID. */
  settingsSheet: GoogleDocRulesSource | null;
  /** Null without STATE_BUCKET: then nothing is recorded. */
  activity: ActivityLog | null;
}

/** The stores everything shares. Needs only Todoist; Claude is checked by what uses it. */
function buildShared(config: Config): Shared | null {
  if (!config.TODOIST_API_TOKEN) return null;

  const tasks = new TodoistTaskStore({ token: config.TODOIST_API_TOKEN!, timeZone: config.TIMEZONE });
  // Look up projects and labels now. A failure is only a warning (request_failed too): the first request
  // tries again, and a new instance is often slow for its first few seconds.
  tasks.warmUp().catch((err: unknown) => log.warn("todoist.init_failed", { error: errorKind(err) }));

  const calendar = new GoogleCalendarStore({
    calendarId: config.GOOGLE_CALENDAR_ID,
    getAccessToken: googleAccessToken([SCOPES.calendar]),
    timeZone: config.TIMEZONE,
  });
  if (!config.GOOGLE_CALENDAR_ID) {
    log.warn("calendar.not_configured", { setting: "GOOGLE_CALENDAR_ID" });
  }

  const rules = new GoogleDocRulesSource({
    docId: config.RULES_DOC_ID,
    getAccessToken: googleAccessToken([SCOPES.docsReadOnly]),
    // With a bucket, the last good copy survives restarts, so a cold start isn't left without the rules.
    store: config.STATE_BUCKET
      ? new GcsRulesCopyStore({ bucket: config.STATE_BUCKET, getAccessToken: googleAccessToken([SCOPES.storage]) })
      : undefined,
    freshWaitMs: config.RULES_FRESH_WAIT_MS,
  });
  const activity = config.STATE_BUCKET
    ? new ActivityLog({
        store: new GcsJsonObject({
          bucket: config.STATE_BUCKET,
          object: ACTIVITY_OBJECT,
          schema: ActivityFileSchema,
          empty: emptyActivity,
          getAccessToken: googleAccessToken([SCOPES.storage]),
        }),
      })
    : null;
  return { tasks, calendar, rules, settingsSheet: settingsSheetSource(config), activity };
}

function buildShare(config: Config, shared: Shared): (input: Parameters<ShareService["share"]>[0]) => Promise<{ summary: string }> {
  const service = new ShareService({
    extractor: new ClaudeShareExtractor({
      createMessage: anthropicCreateMessage(config.ANTHROPIC_API_KEY!),
      model: config.EMAIL_CLAUDE_MODEL,
      timeoutMs: config.EMAIL_CLAUDE_TIMEOUT_MS,
      timeZone: config.TIMEZONE,
    }),
    ...shared,
    activity: shared.activity ?? undefined,
    // The shared file itself, kept so the board can show it (#199).
    files: sharedFiles(config),
    timeZone: config.TIMEZONE,
  });
  return (input) => service.share(input);
}

/**
 * `withClaude`: Claude's settings are there, so items can be changed from the board.
 * `capture`: the same voice capture as Siri and Alexa, for Home's "Say or type what to add" box.
 * `extractor`: the capture's extractor, for the Calendar and Tasks tabs' add boxes (#144).
 */
/** The board's state file and its sign-in (the authenticator code). */
function buildBoardAuth(config: Config): { state: BoardStateService; auth: BoardAuth } {
  const state = new BoardStateService(
    new GcsJsonObject({
      bucket: config.STATE_BUCKET!,
      object: BOARD_STATE_OBJECT,
      schema: BoardStateSchema,
      empty: emptyBoardState,
      getAccessToken: googleAccessToken([SCOPES.storage]),
    }),
  );
  return { state, auth: new BoardAuth({ state, totpKey: base32Decode(config.BOARD_TOTP_SECRET!)!, log }) };
}

/** How long the board waits for the settings Sheet when it has no copy at all (the first read after setup). */
const SETTINGS_READ_MS = 6000;

/**
 * The settings Sheet and its house file (#231), kept like the rules Doc: the
 * last good copy in memory and in STATE_BUCKET. Null without SETTINGS_SHEET_ID.
 */
function settingsSheetSource(config: Config): GoogleDocRulesSource | null {
  if (!config.SETTINGS_SHEET_ID) return null;
  return new GoogleDocRulesSource({
    docId: config.SETTINGS_SHEET_ID,
    logPrefix: "settings",
    // Up to four requests in a row (the Sheet's tabs, their values, then the house file's details and its contents): the
    // first read gets longer than the rules Doc's 1.5 s. After that, the board uses the copy
    // straight away and refreshes it in the background (preferCopy in BoardDataService).
    readTimeoutMs: SETTINGS_READ_MS,
    fetchText: settingsSheetReader({
      sheetId: config.SETTINGS_SHEET_ID,
      getSheetsToken: googleAccessToken([SCOPES.sheetsReadOnly]),
      getDriveToken: googleAccessToken([SCOPES.driveReadOnly]),
    }),
    store: config.STATE_BUCKET
      ? new GcsRulesCopyStore({ bucket: config.STATE_BUCKET, getAccessToken: googleAccessToken([SCOPES.storage]), object: SETTINGS_COPY_OBJECT })
      : undefined,
    log,
  });
}

/** Shared PDFs and images, in STATE_BUCKET under shared/ (#199). Without a bucket, they aren't kept. */
function sharedFiles(config: Config): GcsSharedFileStore | undefined {
  return config.STATE_BUCKET
    ? new GcsSharedFileStore({ bucket: config.STATE_BUCKET, getAccessToken: googleAccessToken([SCOPES.storage]) })
    : undefined;
}

function buildBoard(
  config: Config,
  shared: Shared,
  { state, auth }: { state: BoardStateService; auth: BoardAuth },
  withClaude: boolean,
  capture: CaptureService["capture"] | null,
  extractor: ClaudeExtractor | null,
  gmail: GoogleGmailReader | null,
): AppDeps["board"] {
  const data = new BoardDataService({
    tasks: shared.tasks,
    calendar: shared.calendar,
    timeZone: config.TIMEZONE,
    log,
    rules: shared.rules,
    settingsSheet: shared.settingsSheet ?? undefined,
    extras: () => boardExtras(state),
  });
  // Changing an item from the board: the fast voice model, one call per preview, a cap per screen.
  const changes = withClaude
    ? new BoardChanges({
        tasks: shared.tasks,
        calendar: shared.calendar,
        state,
        proposer: new ClaudeBoardChange({
          createMessage: anthropicCreateMessage(config.ANTHROPIC_API_KEY!),
          rules: shared.rules,
          model: config.CLAUDE_MODEL,
          timeoutMs: config.CLAUDE_TIMEOUT_MS,
          timeZone: config.TIMEZONE,
        }),
        limiter: new RateLimiter(CHANGE_PREVIEWS_PER_HOUR, 60 * 60_000),
        log,
        timeZone: config.TIMEZONE,
        onChange: () => data.clear(),
        activity: shared.activity ?? undefined,
        reader: shared.activity ?? undefined,
      })
    : undefined;
  // The tabs' add boxes: the board's own budget, as Home's box has (VOICE_BUDGET_MS).
  const tabAdds = extractor
    ? new TabAdds({
        extractor,
        tasks: shared.tasks,
        calendar: shared.calendar,
        state,
        timeZone: config.TIMEZONE,
        budgetMs: config.VOICE_BUDGET_MS,
        log,
        onChange: () => data.clear(),
      })
    : undefined;
  return {
    changes,
    capture: capture ?? undefined,
    tabAdds,
    // The mic's speech-to-text, as the service account (needs the Speech-to-Text API enabled; no extra role).
    speech: capture ? new GoogleSpeechToText({ getAccessToken: googleAccessToken([SCOPES.cloudPlatform]) }) : undefined,
    auth,
    data,
    // Read-only, one message at a time, by the ID on the item the board sent (#198).
    gmail: gmail ?? undefined,
    // Read-only: the shared file whose key is on the item the board sent (#199).
    sharedFiles: sharedFiles(config),
    actions: new BoardActions({
      tasks: shared.tasks,
      calendar: shared.calendar,
      state,
      log,
      onChange: () => data.clear(),
      timeZone: config.TIMEZONE,
      activity: shared.activity ?? undefined,
      reader: shared.activity ?? undefined,
    }),
    timeZone: config.TIMEZONE,
    // The Inbox on Home reads what the service added and changed.
    activity: shared.activity ?? undefined,
    // "I'll do it" offers the people who have phones set up for voice.
    people: Object.keys(config.VOICE_TOKENS ?? {}),
    islands: loadIslands(log),
  };
}

/** The family's Gmail, read-only (gmail.readonly), as GMAIL_USER via domain-wide delegation. */
function buildGmail(config: Config): GoogleGmailReader {
  const gmailToken = new DelegatedGmailToken({
    subject: config.GMAIL_USER!,
    getServiceAccountEmail: serviceAccountEmail(),
    getAdcToken: googleAccessToken([SCOPES.iam]),
  });
  return new GoogleGmailReader({ labels: config.GMAIL_LABELS!, getAccessToken: gmailToken.getToken });
}

function buildJobs(config: Config, shared: Shared, later: CaptureLater | null, gmail: GoogleGmailReader): AppDeps["jobs"] {
  const job = new EmailJob({
    gmail,
    state: new GcsProcessedStore({ bucket: config.STATE_BUCKET!, getAccessToken: googleAccessToken([SCOPES.storage]) }),
    extractor: new ClaudeEmailExtractor({
      createMessage: anthropicCreateMessage(config.ANTHROPIC_API_KEY!),
      model: config.EMAIL_CLAUDE_MODEL,
      timeoutMs: config.EMAIL_CLAUDE_TIMEOUT_MS,
      timeZone: config.TIMEZONE,
    }),
    ...shared,
    settingsSheet: shared.settingsSheet ?? undefined,
    activity: shared.activity ?? undefined,
    timeZone: config.TIMEZONE,
    maxPerRun: config.EMAIL_MAX_PER_RUN,
  });
  return {
    verifyIdToken: googleIdTokenVerifier(config.JOB_AUDIENCE!),
    schedulerEmail: config.SCHEDULER_SA_EMAIL!,
    runEmailJob: (options) => job.run(options),
    heartbeat: new GcsHeartbeatStore({ bucket: config.STATE_BUCKET!, getAccessToken: googleAccessToken([SCOPES.storage]) }),
    timeZone: config.TIMEZONE,
    runLaterCapture: later ? (job) => later.run(job) : undefined,
  };
}

/**
 * Siri and the wall board can wait much longer than Alexa's 8 seconds, and
 * ChatGPT longer still (#183); Alexa keeps the default budget.
 */
export function captureBudgets(config: Pick<Config, "VOICE_BUDGET_MS">): Partial<Record<Source, number>> {
  return { siri: config.VOICE_BUDGET_MS, board: config.VOICE_BUDGET_MS, chat: CHAT_BUDGET_MS };
}

/**
 * The capture for Siri, Alexa, ChatGPT and the board, and (with its
 * settings) the background finish for slow Alexa and ChatGPT captures (#143, #183).
 */
function buildCapture(
  config: Config,
  shared: Shared,
): {
  capture: (input: Parameters<CaptureService["capture"]>[0]) => ReturnType<CaptureService["capture"]>;
  later: CaptureLater | null;
  extractor: ClaudeExtractor;
} {
  const createMessage = anthropicCreateMessage(config.ANTHROPIC_API_KEY!);
  const extractor = new ClaudeExtractor({
    createMessage,
    rules: shared.rules,
    model: config.CLAUDE_MODEL,
    timeoutMs: config.CLAUDE_TIMEOUT_MS,
    // A ChatGPT capture's own budget decides; this only lets its background finish run past CLAUDE_TIMEOUT_MS.
    timeoutMsBySource: { chat: CHAT_BACKGROUND_BUDGET_MS },
    timeZone: config.TIMEZONE,
  });

  const missingLater = missingCaptureLaterSettings(config);
  if (missingLater.length > 0) log.warn("capture_later.not_configured", { missing: missingLater.join(", ") });
  // `service` is made below; the background job only calls it once a request comes in.
  let service: CaptureService;
  const later =
    missingLater.length === 0
      ? new CaptureLater({
          store: new GcsLaterStore({ bucket: config.STATE_BUCKET!, getAccessToken: googleAccessToken([SCOPES.storage]) }),
          queue: new CloudTasksQueue({
            queue: config.CAPTURE_QUEUE!,
            serviceUrl: config.JOB_AUDIENCE!,
            serviceAccountEmail: config.SCHEDULER_SA_EMAIL!,
            getAccessToken: googleAccessToken([SCOPES.cloudPlatform]),
          }),
          tasks: shared.tasks,
          calendar: shared.calendar,
          capture: (input, options) => service.capture(input, options),
          budgetMs: config.VOICE_BUDGET_MS,
          chatBudgetMs: CHAT_BACKGROUND_BUDGET_MS,
          timeZone: config.TIMEZONE,
          activity: shared.activity ?? undefined,
        })
      : null;

  service = new CaptureService({
    extractor,
    tasks: shared.tasks,
    calendar: shared.calendar,
    timeZone: config.TIMEZONE,
    budgetMsBySource: captureBudgets(config),
    activity: shared.activity ?? undefined,
    handOff: later
      ? {
          afterMs: HAND_OFF_AFTER_MS,
          quickCheckByMs: QUICK_CHECK_BY_MS,
          quickCheck: new ClaudeQuickCheck({ createMessage, model: config.CLAUDE_MODEL, timeZone: config.TIMEZONE }),
          start: (job, signal) => later.start(job, signal),
          question: (heard) => later.question(heard),
        }
      : undefined,
    chatHandOff: later ? { afterMs: CHAT_HAND_OFF_AFTER_MS, start: (job, signal) => later.start(job, signal) } : undefined,
  });
  return { capture: (input) => service.capture(input), later, extractor };
}
