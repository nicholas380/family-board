import { z } from "zod";
import { base32Decode } from "./board/totp.js";
import { WHOLE_NUMBER } from "./domain/types.js";

/**
 * Settings and secrets, read once from the environment at startup.
 * On Cloud Run, secrets are injected from Secret Manager as environment
 * variables. Locally they come from .env (never committed).
 *
 * Secrets are optional so /health and /board still work without them.
 * Routes that need a secret check for it and answer 503 "Not configured".
 */

/** An unset variable and an empty one (`KEY=` in .env) both mean "not set". */
const optionalString = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.string().optional(),
);

/** Name -> SHA-256 hex hash of that phone's voice token. */
export const VoiceTokensSchema = z.record(
  z.string().min(1).max(40),
  z.string().regex(/^[0-9a-f]{64}$/i, "Expected a SHA-256 hex hash"),
);
export type VoiceTokens = z.infer<typeof VoiceTokensSchema>;

const voiceTokens = z.preprocess((v) => {
  if (typeof v !== "string" || v.trim() === "") return undefined;
  try {
    return JSON.parse(v);
  } catch {
    return v; // Not JSON: fails the record check below, which names the setting.
  }
}, VoiceTokensSchema.optional());

/** JSON array of Gmail label names, e.g. ["Family Inbox","Family Inbox/School - Oakfield"]. */
const gmailLabels = z.preprocess((v) => {
  if (typeof v !== "string" || v.trim() === "") return undefined;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}, z.array(z.string().min(1)).min(1).optional());

const blankIsUnset = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

const ConfigSchema = z.object({
  PORT: z.coerce.number().refine(Number.isInteger, WHOLE_NUMBER).positive().default(8080),
  TIMEZONE: z.string().default("Europe/London"),
  RULES_DOC_ID: optionalString,
  /** The family's settings Sheet (#231). Unset: the board's settings come from the rules Doc's lines. */
  SETTINGS_SHEET_ID: z.preprocess(blankIsUnset, z.string().regex(/^[A-Za-z0-9_-]{20,}$/, "Expected a Google Sheet ID").optional()),
  GOOGLE_CALENDAR_ID: optionalString,
  ANTHROPIC_API_KEY: optionalString,
  TODOIST_API_TOKEN: optionalString,
  VOICE_TOKENS: voiceTokens,
  /** The Alexa skill's ID (amzn1.ask.skill.…). Not a secret: it's in every request. */
  ALEXA_SKILL_ID: optionalString,

  // Email job
  /** The Gmail account the job reads, by domain-wide delegation. */
  GMAIL_USER: optionalString,
  GMAIL_LABELS: gmailLabels,
  /** GCS bucket holding the job's record of processed messages. */
  STATE_BUCKET: optionalString,
  /** The audience Cloud Scheduler's OIDC token must carry: the service URL. */
  JOB_AUDIENCE: optionalString,
  /**
   * The service's public URL (https://…run.app), for the ChatGPT plugin's
   * OAuth (#190). Unset: JOB_AUDIENCE, which is the same URL.
   */
  PUBLIC_URL: z.preprocess(
    (v) => (typeof v === "string" ? (v.trim() === "" ? undefined : v.trim().replace(/\/+$/, "")) : v),
    z.string().regex(/^https:\/\/[^/?#\s]+$/, "Expected https://host, with no path").optional(),
  ),
  /** The service account Cloud Scheduler signs its token as. */
  SCHEDULER_SA_EMAIL: optionalString,
  /**
   * The Cloud Tasks queue that finishes slow Alexa captures in the background
   * (#143): projects/<project>/locations/<region>/queues/<queue>. Unset: a
   * slow capture is saved to Needs sorting, as before.
   */
  CAPTURE_QUEUE: z.preprocess(blankIsUnset, z.string().regex(/^projects\/[^/]+\/locations\/[^/]+\/queues\/[^/]+$/).optional()),
  EMAIL_CLAUDE_MODEL: z.preprocess(blankIsUnset, z.string().default("claude-sonnet-5-5")),
  EMAIL_CLAUDE_TIMEOUT_MS: z.preprocess(blankIsUnset, z.coerce.number().refine(Number.isInteger, WHOLE_NUMBER).positive().default(60000)),
  /** The wall board's authenticator secret: base32, 160 bits. Make one with `npm run make-totp`. */
  BOARD_TOTP_SECRET: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z
      .string()
      .refine((s) => base32Decode(s)?.length === 20, "Expected a base32 secret of 160 bits")
      .optional(),
  ),
  EMAIL_MAX_PER_RUN: z.preprocess(blankIsUnset, z.coerce.number().refine(Number.isInteger, WHOLE_NUMBER).positive().max(100).default(10)),
  CLAUDE_MODEL: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().default("claude-haiku-5-5"),
  ),
  /**
   * A backstop on any one voice extraction. Each route's own budget normally
   * decides first: about 5 s for Alexa, VOICE_BUDGET_MS for Siri.
   */
  CLAUDE_TIMEOUT_MS: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().refine(Number.isInteger, WHOLE_NUMBER).positive().default(20000),
  ),
  /** The whole time a Siri request may take, cold start included. Alexa keeps its own ~6.5 s. */
  VOICE_BUDGET_MS: z.preprocess(blankIsUnset, z.coerce.number().refine(Number.isInteger, WHOLE_NUMBER).min(3000).max(55000).default(20000)),
  /** On a cold start, how long to wait for the live rules Doc before using the stored copy. */
  RULES_FRESH_WAIT_MS: z.preprocess(blankIsUnset, z.coerce.number().refine(Number.isInteger, WHOLE_NUMBER).nonnegative().max(5000).default(800)),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    // List which settings are wrong, never their values (some are secrets).
    const fields = [...new Set(parsed.error.issues.map((i) => String(i.path[0])))].join(", ");
    throw new Error(`Invalid configuration: ${fields}`);
  }
  return parsed.data;
}

/** The secrets capture needs (both /voice and /alexa). Returns the names of any that are missing. */
export function missingCaptureSettings(config: Config): string[] {
  const missing: string[] = [];
  if (!config.ANTHROPIC_API_KEY) missing.push("ANTHROPIC_API_KEY");
  if (!config.TODOIST_API_TOKEN) missing.push("TODOIST_API_TOKEN");
  return missing;
}

/** What /voice needs. Returns the names of any that are missing. */
export function missingVoiceSettings(config: Config): string[] {
  const missing = missingCaptureSettings(config);
  if (!config.VOICE_TOKENS || Object.keys(config.VOICE_TOKENS).length === 0) {
    missing.push("VOICE_TOKENS");
  }
  return missing;
}

/** What the email job needs. Returns the names of any that are missing. */
export function missingEmailJobSettings(config: Config): string[] {
  const missing = missingCaptureSettings(config);
  for (const key of ["GMAIL_USER", "GMAIL_LABELS", "STATE_BUCKET", "JOB_AUDIENCE", "SCHEDULER_SA_EMAIL"] as const) {
    if (!config[key]) missing.push(key);
  }
  return missing;
}

/** What the wall board needs. Returns the names of any that are missing. */
export function missingBoardSettings(config: Config): string[] {
  const missing: string[] = [];
  for (const key of ["BOARD_TOTP_SECRET", "STATE_BUCKET", "TODOIST_API_TOKEN"] as const) {
    if (!config[key]) missing.push(key);
  }
  return missing;
}

/** The URL the ChatGPT plugin's OAuth names itself by (#190), or null. */
export function publicUrl(config: Config): string | null {
  return config.PUBLIC_URL ?? config.JOB_AUDIENCE?.trim().replace(/\/+$/, "") ?? null;
}

/** What the ChatGPT plugin (/mcp and /oauth, #190) needs. Returns the names of any that are missing. */
export function missingMcpSettings(config: Config): string[] {
  const missing = [...new Set([...missingVoiceSettings(config), ...missingBoardSettings(config)])];
  if (!publicUrl(config)) missing.push("PUBLIC_URL");
  return missing;
}

/** What /alexa needs. Returns the names of any that are missing. */
export function missingAlexaSettings(config: Config): string[] {
  const missing = missingCaptureSettings(config);
  if (!config.ALEXA_SKILL_ID) missing.push("ALEXA_SKILL_ID");
  return missing;
}

/** What finishing slow Alexa captures in the background needs (#143). Returns the names of any that are missing. */
export function missingCaptureLaterSettings(config: Config): string[] {
  const missing: string[] = [];
  for (const key of ["CAPTURE_QUEUE", "STATE_BUCKET", "JOB_AUDIENCE", "SCHEDULER_SA_EMAIL"] as const) {
    if (!config[key]) missing.push(key);
  }
  return missing;
}
