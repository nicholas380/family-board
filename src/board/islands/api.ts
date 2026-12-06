import type { ApiResult } from "../shared.js";

export type Send = (
  action: string,
  body: Record<string, string>,
  csrf: string,
  done: (result: ApiResult) => void,
  options?: { timeoutMs?: number },
) => void;

let inFlight = 0;
/** How many actions are on their way: the page doesn't reload while any are. */
export const pending = (): number => inFlight;

/**
 * Sends one board action to POST /board/api/actions/:action, with the CSRF
 * token in X-CSRF-Token. Anything that isn't a proper answer (no network,
 * a timeout, 20 seconds unless the caller says, a sign-in page) comes back
 * as outcome "failed".
 */
export const sendAction: Send = (action, body, csrf, done, options) => {
  inFlight++;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), (options && options.timeoutMs) || 20_000);
  fetch("/board/api/actions/" + action, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-CSRF-Token": csrf },
    body: JSON.stringify(body),
    signal: controller.signal,
  })
    .then((res) => res.json() as Promise<ApiResult | null>)
    .then((parsed) => (parsed && typeof parsed.outcome === "string" ? parsed : failed))
    .catch(() => failed)
    .then((result) => {
      clearTimeout(timer);
      inFlight--;
      done(result);
    });
};

const failed: ApiResult = { ok: false, outcome: "failed" };

/** What the mic gets back: the words heard, and the HTTP status (0 if it didn't arrive). */
export interface Heard {
  ok: boolean;
  text: string;
  status: number;
}
export type Transcribe = (audio: Blob, csrf: string, done: (heard: Heard) => void) => void;

/**
 * Sends a recording to POST /board/api/transcribe (#78), as the raw body
 * with its own audio/webm type. Counts as an action on its way, so the page
 * doesn't reload under it. Gives up after 25 seconds.
 */
export const sendAudio: Transcribe = (audio, csrf, done) => {
  inFlight++;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25_000);
  let status = 0;
  fetch("/board/api/transcribe", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": audio.type || "audio/webm", Accept: "application/json", "X-CSRF-Token": csrf },
    body: audio,
    signal: controller.signal,
  })
    .then((res) => {
      status = res.status;
      return res.json() as Promise<{ ok?: unknown; text?: unknown } | null>;
    })
    .then((parsed): Heard => {
      const ok = !!parsed && parsed.ok === true && typeof parsed.text === "string";
      return { ok, text: ok ? (parsed!.text as string) : "", status };
    })
    .catch((): Heard => ({ ok: false, text: "", status }))
    .then((heard) => {
      clearTimeout(timer);
      inFlight--;
      done(heard);
    });
};
