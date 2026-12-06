import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { log } from "./log.js";
import { buildServices } from "./services.js";

const config = loadConfig();
const app = createApp(buildServices(config));

serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  log.info("server.listening", { port: info.port, model: config.CLAUDE_MODEL });
});
