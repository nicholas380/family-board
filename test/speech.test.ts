import { describe, expect, it } from "vitest";
import { GoogleSpeechToText, SpeechError } from "../src/integrations/speech.js";

/** Google Speech-to-Text V1, with fetch faked (#78). */

type Call = { url: string; init: RequestInit };

function fakeFetch(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer();
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const speech = (fetch: typeof globalThis.fetch, timeoutMs?: number) =>
  new GoogleSpeechToText({ getAccessToken: async () => "tok", fetch, timeoutMs });

describe("GoogleSpeechToText", () => {
  it("asks V1 recognize for en-GB, WebM/Opus, latest_short, with the clip in base64 and the token", async () => {
    const f = fakeFetch(() => json({ results: [{ alternatives: [{ transcript: "add loo roll", confidence: 0.9 }] }] }));
    const text = await speech(f.fetch).transcribe(new Uint8Array([1, 2, 3]));
    expect(text).toBe("add loo roll");
    expect(f.calls[0]!.url).toBe("https://speech.googleapis.com/v1/speech:recognize");
    expect(f.calls[0]!.init.method).toBe("POST");
    expect((f.calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    const body = JSON.parse(f.calls[0]!.init.body as string);
    expect(body).toEqual({
      config: {
        encoding: "WEBM_OPUS",
        sampleRateHertz: 48000,
        languageCode: "en-GB",
        model: "latest_short",
        enableAutomaticPunctuation: true,
        maxAlternatives: 1,
      },
      audio: { content: "AQID" },
    });
  });

  it("joins the stretches of the clip, best guess each, and gives empty for nothing heard", async () => {
    const two = fakeFetch(() => json({ results: [{ alternatives: [{ transcript: " loo roll " }, { transcript: "lou role" }] }, { alternatives: [{ transcript: "and milk" }] }] }));
    expect(await speech(two.fetch).transcribe(new Uint8Array([1]))).toBe("loo roll and milk");
    expect(await speech(fakeFetch(() => json({})).fetch).transcribe(new Uint8Array([1]))).toBe("");
    expect(await speech(fakeFetch(() => json({ results: [{}] })).fetch).transcribe(new Uint8Array([1]))).toBe("");
  });

  it("throws SpeechError with the status and Google's code, and nothing from the body", async () => {
    const f = fakeFetch(() =>
      json({ error: { status: "PERMISSION_DENIED", message: "add loo roll", details: [{ reason: "SERVICE_DISABLED" }] } }, 403),
    );
    const err = await speech(f.fetch).transcribe(new Uint8Array([1])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SpeechError);
    expect(err).toMatchObject({ status: 403, reason: "SERVICE_DISABLED" });
    expect(String((err as Error).message)).not.toContain("loo roll");
  });

  it("throws SpeechError for an answer that doesn't make sense", async () => {
    const odd = fakeFetch(() => json({ results: "loo roll" }));
    await expect(speech(odd.fetch).transcribe(new Uint8Array([1]))).rejects.toMatchObject({ name: "SpeechError", status: 0 });
    const notJson = fakeFetch(() => new Response("<html>", { status: 200 }));
    await expect(speech(notJson.fetch).transcribe(new Uint8Array([1]))).rejects.toMatchObject({ status: 0 });
  });

  it("gives up after its time limit", async () => {
    const slow = (async (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("timed out", "TimeoutError")));
      })) as unknown as typeof globalThis.fetch;
    await expect(speech(slow, 20).transcribe(new Uint8Array([1]))).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
