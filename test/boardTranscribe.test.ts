import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { RateLimiter } from "../src/auth/rateLimit.js";
import { BoardActions } from "../src/board/actions.js";
import { BoardAuth, csrfTokenFor } from "../src/board/auth.js";
import { BoardDataService } from "../src/board/data.js";
import { AUDIO_MAX_BYTES } from "../src/board/shared.js";
import { BoardStateService, emptyBoardState, type BoardState, type VersionedStore } from "../src/board/state.js";
import { base32Decode, newSecret, totp } from "../src/board/totp.js";
import { SpeechError } from "../src/integrations/speech.js";
import { memoryLogger } from "../src/log.js";
import type { TabAdds } from "../src/board/tabAdd.js";
import { FakeCalendarStore, FakeSpeechToText, FakeTaskStore } from "./fakes.js";

/**
 * The mic's route (#78): POST /board/api/transcribe takes a WebM clip from
 * a signed-in screen and answers { ok, text }. Speech-to-text is faked.
 */

const KEY = base32Decode(newSecret())!;
const NOW = new Date("2026-11-25T10:00:00Z");
const HEARD = "add loo roll and a PE kit reminder";

class MemoryState implements VersionedStore<BoardState> {
  value: BoardState = emptyBoardState();
  generation = 1;
  async load() {
    return { value: structuredClone(this.value), generation: String(this.generation) };
  }
  async save(value: BoardState, generation: string) {
    if (generation !== String(this.generation)) return null;
    this.value = structuredClone(value);
    return String(++this.generation);
  }
}

function setup(options: { speech?: FakeSpeechToText | null; capture?: boolean; limiter?: RateLimiter } = {}) {
  const now = () => NOW;
  const log = memoryLogger();
  const tasks = new FakeTaskStore();
  const calendar = new FakeCalendarStore();
  const state = new BoardStateService(new MemoryState(), now);
  const data = new BoardDataService({ tasks, calendar, timeZone: "Europe/London", log, now });
  const speech = options.speech === null ? undefined : options.speech ?? new FakeSpeechToText(HEARD);
  const app = createApp({
    board: {
      auth: new BoardAuth({ state, totpKey: KEY, log, now }),
      data,
      actions: new BoardActions({ tasks, calendar, state, log, now, onChange: () => data.clear() }),
      log,
      now,
      capture: options.capture === false ? undefined : async () => ({ summary: "Added." }),
      speech,
      transcribeLimiter: options.limiter,
      // Only whether it's there matters to the page.
      tabAdds: options.capture === false ? undefined : ({} as TabAdds),
      islands: { file: "islands.test.js", code: "" },
    },
  });

  async function pair(name = "Kitchen") {
    const c = totp(KEY, NOW);
    const res = await app.request("/board/login", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ entered: c.slice(0, 5), key: c[5]!, name }).toString(),
    });
    return /fb_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  }
  const send = (
    cookie: string | null,
    audio: Uint8Array<ArrayBuffer>,
    headers: Record<string, string | null> = {},
  ) => {
    const all: Record<string, string | null> = {
      "Content-Type": "audio/webm;codecs=opus",
      Accept: "application/json",
      ...(cookie ? { Cookie: `fb_session=${cookie}`, "X-CSRF-Token": csrfTokenFor(cookie) } : {}),
      ...headers,
    };
    const sent: Record<string, string> = {};
    for (const [k, v] of Object.entries(all)) if (v !== null) sent[k] = v;
    return app.request("/board/api/transcribe", { method: "POST", headers: sent, body: audio });
  };
  const get = (path: string, cookie: string) => app.request(path, { headers: { Cookie: `fb_session=${cookie}` } });
  return { app, log, speech, pair, send, get };
}

const clip = (bytes = 4_000): Uint8Array<ArrayBuffer> => new Uint8Array(bytes).fill(7);

describe("POST /board/api/transcribe", () => {
  it("answers the words heard, and nothing else", async () => {
    const s = setup();
    const cookie = await s.pair("Hall");
    const res = await s.send(cookie, clip(4_000));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, text: HEARD });
    expect(s.speech!.calls).toEqual([4_000]);
  });

  it("answers ok with no text when nothing was heard", async () => {
    const s = setup({ speech: new FakeSpeechToText("") });
    const res = await s.send(await s.pair(), clip());
    expect(await res.json()).toEqual({ ok: true, text: "" });
  });

  it("takes plain audio/webm too", async () => {
    const s = setup();
    const res = await s.send(await s.pair(), clip(), { "Content-Type": "audio/webm" });
    expect(res.status).toBe(200);
  });

  it("refuses no session, and a missing or wrong CSRF token, without transcribing", async () => {
    const s = setup();
    const cookie = await s.pair();
    expect((await s.send(null, clip())).status).toBe(401);
    expect((await s.send(cookie, clip(), { "X-CSRF-Token": null })).status).toBe(403);
    expect((await s.send(cookie, clip(), { "X-CSRF-Token": "wrong" })).status).toBe(403);
    expect(s.speech!.calls).toHaveLength(0);
  });

  it("refuses anything that isn't audio/webm", async () => {
    const s = setup();
    const cookie = await s.pair();
    for (const type of ["audio/ogg", "audio/mp4", "application/json", "text/plain", "audio/webmx"]) {
      const res = await s.send(cookie, clip(), { "Content-Type": type });
      expect(res.status, type).toBe(415);
      expect(await res.json()).toEqual({ ok: false, text: "" });
    }
    expect(s.speech!.calls).toHaveLength(0);
  });

  it("refuses a clip over the size cap, and an empty one", async () => {
    const s = setup();
    const cookie = await s.pair();
    expect((await s.send(cookie, clip(AUDIO_MAX_BYTES))).status).toBe(200);
    const big = await s.send(cookie, clip(AUDIO_MAX_BYTES + 1));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ ok: false, text: "" });
    expect((await s.send(cookie, new Uint8Array(0))).status).toBe(400);
    expect(s.speech!.calls).toEqual([AUDIO_MAX_BYTES]);
  });

  it("limits clips per screen session", async () => {
    const s = setup({ limiter: new RateLimiter(2, 60 * 60_000) });
    const cookie = await s.pair();
    expect((await s.send(cookie, clip())).status).toBe(200);
    expect((await s.send(cookie, clip())).status).toBe(200);
    expect((await s.send(cookie, clip())).status).toBe(429);
    expect(s.speech!.calls).toHaveLength(2);
    expect(s.log.lines.some((l) => l.message === "board.transcribe" && l.fields?.outcome === "too-many")).toBe(true);
  });

  it("answers 503 when speech-to-text fails, or isn't set up", async () => {
    const failing = setup({ speech: new FakeSpeechToText(new SpeechError(403, "SERVICE_DISABLED")) });
    const res = await failing.send(await failing.pair(), clip());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false, text: "" });
    const line = failing.log.lines.find((l) => l.message === "board.transcribe")!;
    expect(line.fields).toMatchObject({ outcome: "failed", error: "SpeechError (403)", reason: "SERVICE_DISABLED" });

    const off = setup({ speech: null });
    expect((await off.send(await off.pair(), clip())).status).toBe(503);
  });

  it("is off without capture, since what's heard couldn't be added", async () => {
    const s = setup({ capture: false });
    const speech = s.speech!;
    expect((await s.send(await s.pair(), clip())).status).toBe(503);
    expect(speech.calls).toHaveLength(0);
  });

  it("never logs the audio or the words, only counts, timings and outcomes", async () => {
    const s = setup();
    const cookie = await s.pair();
    await s.send(cookie, clip(1234));
    await s.send(cookie, clip(), { "Content-Type": "audio/ogg" });
    await s.send(cookie, clip(AUDIO_MAX_BYTES + 1));
    const logged = JSON.stringify(s.log.lines);
    expect(logged).not.toContain("loo roll");
    expect(logged).not.toContain("PE kit");
    expect(logged).not.toContain("BwcH"); // base64 of the clip's bytes
    expect(logged).not.toMatch(/7,7,7/);
    const done = s.log.lines.find((l) => l.message === "board.transcribe" && l.fields?.outcome === "done")!;
    expect(done.fields).toEqual({ screen: "Kitchen", outcome: "done", bytes: 1234, words: 8, ms: expect.any(Number) });
    expect(s.log.lines.some((l) => l.fields?.outcome === "too-large")).toBe(true);
  });
});

describe("the mic on the page", () => {
  const islandProps = (html: string, name: string) => {
    const m = new RegExp(`data-island="${name}"[\\s\\S]*?<script type="application/json"[^>]*>([\\s\\S]*?)</script>`).exec(html);
    return JSON.parse(m![1]!.replace(/\\u003c/g, "<")) as { mic?: boolean };
  };

  it("is offered to Home's add island and Shopping's island when speech is set up", async () => {
    const s = setup();
    const cookie = await s.pair();
    expect(islandProps(await (await s.get("/board", cookie)).text(), "add").mic).toBe(true);
    expect(islandProps(await (await s.get("/board/shopping", cookie)).text(), "shopping").mic).toBe(true);
  });

  it("is offered to the Calendar and Tasks tabs' add boxes, and to To check's Change (#144)", async () => {
    const s = setup();
    const cookie = await s.pair();
    const tasks = await (await s.get("/board/tasks", cookie)).text();
    expect(islandProps(tasks, "tabadd").mic).toBe(true);
    expect(islandProps(tasks, "inbox").mic).toBe(true);
    expect(islandProps(await (await s.get("/board/calendar", cookie)).text(), "tabadd").mic).toBe(true);
    const off = setup({ speech: null });
    const offCookie = await off.pair();
    const plain = await (await off.get("/board/tasks", offCookie)).text();
    expect(islandProps(plain, "tabadd").mic).toBe(false);
    expect(islandProps(plain, "inbox").mic).toBe(false);
    expect(plain).not.toMatch(/>Speak</);
  });

  it("isn't offered without speech-to-text, and the plain forms never change", async () => {
    const s = setup({ speech: null });
    const cookie = await s.pair();
    const home = await (await s.get("/board", cookie)).text();
    expect(islandProps(home, "add").mic).toBe(false);
    expect(islandProps(await (await s.get("/board/shopping", cookie)).text(), "shopping").mic).toBe(false);
    // Without JavaScript the typed box is the whole feature: no mic in the server HTML.
    expect(home).not.toMatch(/>Speak</);
  });
});
