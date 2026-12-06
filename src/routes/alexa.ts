import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { handleAlexa, type AlexaLater } from "../alexa/handler.js";
import type { AlexaVerifier } from "../alexa/verify.js";
import type { CaptureInput, CaptureOutcome } from "../capture/service.js";
import { errorKind, log as defaultLog, type Logger } from "../log.js";

/**
 * POST /alexa: requests from the Family Board Alexa skill.
 *
 * Every request is verified (signature, certificate, timestamp, skill ID)
 * before anything else happens. A failure is a 400 with the reason logged,
 * never the body.
 */

export interface AlexaDeps {
  verifier: AlexaVerifier;
  capture: (input: CaptureInput) => Promise<CaptureOutcome>;
  /** Captures finishing in the background (#143). Without it, "yes" and "no" mean what they always have. */
  later?: AlexaLater;
  log?: Logger;
}

/** `deps` is null when /alexa's settings aren't set: it then answers 503. */
export function alexaRoute(deps: AlexaDeps | null): Hono {
  const route = new Hono();

  if (!deps) {
    route.post("/", (c) => c.json({ error: "Not configured" }, 503));
    return route;
  }

  const log = deps.log ?? defaultLog;

  route.post(
    "/",
    bodyLimit({ maxSize: 128 * 1024, onError: (c) => c.json({ error: "Bad request" }, 413) }),
    async (c) => {
      const started = Date.now();
      // The signature covers the exact bytes Amazon sent, so read them raw.
      const raw = new Uint8Array(await c.req.arrayBuffer());
      const result = await deps.verifier.verify(
        { certChainUrl: c.req.header("SignatureCertChainUrl"), signature: c.req.header("Signature-256") },
        raw,
      );
      const verifyMs = Date.now() - started;
      if (!result.ok) {
        log.warn("alexa.rejected", { reason: result.reason });
        return c.json({ error: "Bad request" }, 400);
      }

      const { type } = result.request.request;
      const intent = result.request.request.intent?.name ?? null;
      if (type === "SessionEndedRequest") {
        // Says why Alexa gave up (e.g. ERROR / INVALID_RESPONSE), never what was said.
        const { reason, error } = result.request.request;
        log.info("alexa.session_ended", { reason: reason ?? null, errorType: error?.type ?? null });
      }
      try {
        const response = await handleAlexa(result.request, deps.capture, deps.later);
        // A small uptimeS means this request probably waited for a cold start.
        log.info("alexa.handled", { type, intent, ms: Date.now() - started, verifyMs, uptimeS: Math.round(process.uptime()) });
        return response ? c.json(response) : c.body(null, 200);
      } catch (err) {
        log.error("alexa.failed", { type, intent, error: errorKind(err) });
        return c.json({
          version: "1.0",
          response: {
            outputSpeech: { type: "PlainText", text: "Sorry, something went wrong. Please try again." },
            shouldEndSession: true,
          },
        });
      }
    },
  );

  return route;
}
