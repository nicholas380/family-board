import { z } from "zod";
import { withTimeout } from "../abort.js";
import type { GetAccessToken } from "./google.js";
import type { SpeechToText } from "./types.js";

/**
 * Google Cloud Speech-to-Text V1 (speech:recognize), for the wall board's
 * mic (#78). V1 because its first 60 minutes a month are free; V2 has no
 * free allowance.
 *
 * - en-GB, WebM/Opus at 48 kHz (what Chrome's MediaRecorder makes), the
 *   `latest_short` model for a sentence or two.
 * - Data logging is not opted into: that's a setting on the Cloud project,
 *   and it stays off, so Google doesn't keep the audio.
 * - The audio is sent once and not kept. Neither it nor the text goes in an
 *   error: SpeechError carries the HTTP status and Google's error code only.
 */

const ENDPOINT = "https://speech.googleapis.com/v1/speech:recognize";
/** A 30-second clip comes back in a few seconds; past this, the board falls back to typing. */
export const SPEECH_TIMEOUT_MS = 15_000;

const RecognizeResponse = z.object({
  results: z
    .array(
      z.object({
        alternatives: z.array(z.object({ transcript: z.string().max(5_000).optional() })).optional(),
      }),
    )
    .max(100)
    .optional(),
});

const GoogleError = z.object({
  error: z.object({
    status: z.string().optional(),
    details: z.array(z.object({ reason: z.string().optional() })).optional(),
  }),
});
/** Google's codes are CONSTANT_CASE (PERMISSION_DENIED, SERVICE_DISABLED). Anything else isn't kept. */
const GOOGLE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

export class SpeechError extends Error {
  override name = "SpeechError";
  constructor(
    /** The HTTP status, or 0 for an answer that didn't make sense. */
    readonly status: number,
    /** Google's error.details[].reason or error.status, e.g. SERVICE_DISABLED. */
    readonly reason: string | null = null,
  ) {
    super(status ? `Speech-to-Text returned ${status}` : "Speech-to-Text gave an answer that didn't make sense");
  }

  static async from(res: Response): Promise<SpeechError> {
    let reason: string | null = null;
    try {
      const parsed = GoogleError.safeParse(await res.json());
      if (parsed.success) {
        const codes = [...(parsed.data.error.details ?? []).map((d) => d.reason), parsed.data.error.status];
        reason = codes.find((c): c is string => !!c && GOOGLE_CODE.test(c)) ?? null;
      }
    } catch {
      // Not JSON: the HTTP status is all there is.
    }
    return new SpeechError(res.status, reason);
  }
}

export interface GoogleSpeechOptions {
  /** Cloud Platform scope (SCOPES.cloudPlatform). */
  getAccessToken: GetAccessToken;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class GoogleSpeechToText implements SpeechToText {
  constructor(private readonly options: GoogleSpeechOptions) {}

  async transcribe(audio: Uint8Array, options: { signal?: AbortSignal } = {}): Promise<string> {
    const signal = withTimeout(options.signal, this.options.timeoutMs ?? SPEECH_TIMEOUT_MS);
    const token = await this.options.getAccessToken();
    const res = await (this.options.fetch ?? fetch)(ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        config: {
          encoding: "WEBM_OPUS",
          sampleRateHertz: 48_000,
          languageCode: "en-GB",
          model: "latest_short",
          enableAutomaticPunctuation: true,
          maxAlternatives: 1,
        },
        audio: { content: Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength).toString("base64") },
      }),
      signal,
    });
    if (!res.ok) throw await SpeechError.from(res);
    const parsed = RecognizeResponse.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new SpeechError(0);
    // Each result is a stretch of the clip, in order; the first alternative is the best guess.
    return (parsed.data.results ?? [])
      .map((r) => r.alternatives?.[0]?.transcript ?? "")
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }
}

