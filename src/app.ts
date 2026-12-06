import { Hono } from "hono";
import { alexaRoute, type AlexaDeps } from "./routes/alexa.js";
import { boardRoute, type BoardDeps } from "./routes/board.js";
import { chatRoute, type ChatDeps } from "./routes/chat.js";
import { health } from "./routes/health.js";
import { jobsRoute, type JobsDeps } from "./routes/jobs.js";
import { mcpRoute, type McpDeps } from "./routes/mcp.js";
import { oauthRoute, type OAuthDeps } from "./routes/oauth.js";
import { shareRoute, type ShareDeps } from "./routes/share.js";
import { voiceRoute, type VoiceDeps } from "./routes/voice.js";

export interface AppDeps {
  /** Null or missing when /voice's secrets aren't set: it then answers 503. */
  voice?: VoiceDeps | null;
  /** Null or missing when /chat's settings aren't set (the same as /voice's): it then answers 503. */
  chat?: ChatDeps | null;
  /** Null or missing when the ChatGPT plugin's settings aren't set (#190): /mcp then answers 503. */
  mcp?: McpDeps | null;
  /** Null or missing with `mcp`: the plugin's sign-in. */
  oauth?: OAuthDeps | null;
  /** Null or missing when /alexa's settings aren't set: it then answers 503. */
  alexa?: AlexaDeps | null;
  /** Null or missing when the email job's settings aren't set: /jobs/email then answers 503. */
  jobs?: JobsDeps | null;
  /** Null or missing when /share's settings aren't set (the same as /voice's): it then answers 503. */
  share?: ShareDeps | null;
  /** Null or missing when the board's settings aren't set: /board then says "Not set up yet". */
  board?: BoardDeps | null;
}

/**
 * The web app, without starting a server, so tests can call it directly
 * with fakes in place of the real services.
 */
export function createApp(deps: AppDeps = {}) {
  const app = new Hono();

  app.route("/health", health);
  app.route("/board", boardRoute(deps.board ?? null));
  app.route("/voice", voiceRoute(deps.voice ?? null));
  app.route("/chat", chatRoute(deps.chat ?? null));
  app.route("/mcp", mcpRoute(deps.mcp ?? null));
  app.route("/", oauthRoute(deps.oauth ?? null));
  app.route("/alexa", alexaRoute(deps.alexa ?? null));
  app.route("/jobs", jobsRoute(deps.jobs ?? null));
  app.route("/share", shareRoute(deps.share ?? null));

  app.get("/", (c) => c.redirect("/board"));
  // Browsers ask for this on every page. There's no icon: say so quietly, and for a week, so the logs
  // don't fill with 404s.
  app.get("/favicon.ico", (c) => c.body(null, 204, { "Cache-Control": "public, max-age=604800" }));
  app.notFound((c) => c.json({ error: "Not found" }, 404));

  return app;
}
