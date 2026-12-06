/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddBox, resetAddBox } from "../../src/board/islands/AddBox.js";
import type { Heard, Send, Transcribe } from "../../src/board/islands/api.js";
import { MIC_MESSAGES, MIME_TYPES, startRecording, type Recording, type StartRecording } from "../../src/board/islands/Mic.js";
import { cancelRefresh, quiet } from "../../src/board/islands/refresh.js";
import { Shopping } from "../../src/board/islands/Shopping.js";
import { DRAFT_ID, MIC_MAX_SECONDS, type ApiResult } from "../../src/board/shared.js";

/**
 * The mic (#78) on Home and Shopping: tap to record, tap to stop, "Heard: …",
 * Add through voice-add. The microphone and speech-to-text are faked.
 */

beforeEach(() => {
  vi.useFakeTimers();
  resetAddBox();
  window.fbBoard = { refresh: vi.fn() };
});

afterEach(() => {
  cleanup();
  cancelRefresh();
  vi.useRealTimers();
  delete window.fbBoard;
});

const later = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const flush = () => act(async () => void (await Promise.resolve()));

function fakeMic(options: { refuse?: boolean } = {}) {
  const state = { started: 0, stopped: 0, cancelled: 0 };
  const start: StartRecording = () => {
    if (options.refuse) return Promise.reject(new DOMException("denied", "NotAllowedError"));
    state.started++;
    const rec: Recording = {
      stop: () => {
        state.stopped++;
        return Promise.resolve(new Blob(["opus"], { type: "audio/webm;codecs=opus" }));
      },
      cancel: () => void state.cancelled++,
    };
    return Promise.resolve(rec);
  };
  return { start, state };
}

function fakeTranscribe() {
  const calls: { audio: Blob; answer: (h: Heard) => Promise<void> }[] = [];
  const transcribe: Transcribe = (audio, _csrf, done) => {
    calls.push({ audio, answer: (h) => act(() => done(h)) });
  };
  return { transcribe, calls };
}

function fakeSend() {
  const calls: { action: string; body: Record<string, string>; answer: (r: ApiResult) => void }[] = [];
  const send: Send = (action, body, _csrf, done) => {
    calls.push({ action, body, answer: (r) => act(() => done(r)) });
  };
  return { send, calls };
}

const speak = () => fireEvent.click(screen.getByRole("button", { name: "Speak" }));
const stop = () => fireEvent.click(screen.getByRole("button", { name: "Stop" }));
const heardBox = () => screen.getByLabelText("Heard:") as HTMLInputElement;

async function recordAndHear(text: string) {
  const mic = fakeMic();
  const t = fakeTranscribe();
  const s = fakeSend();
  render(<AddBox csrf="c" mic send={s.send} start={mic.start} transcribe={t.transcribe} />);
  speak();
  await flush();
  stop();
  await flush();
  await t.calls[0]!.answer({ ok: true, text, status: 200 });
  return { mic, t, s };
}

describe("the mic on Home", () => {
  it("isn't there unless the server offers it", () => {
    render(<AddBox csrf="c" start={fakeMic().start} />);
    expect(screen.queryByRole("button", { name: "Speak" })).toBeNull();
  });

  it("records with a timer, stops on a tap, sends the clip, and shows what it heard to edit", async () => {
    const mic = fakeMic();
    const t = fakeTranscribe();
    render(<AddBox csrf="c" mic start={mic.start} transcribe={t.transcribe} send={fakeSend().send} />);
    speak();
    await flush();
    expect(mic.state.started).toBe(1);
    expect(screen.getByText(/Recording 0:00 of 0:30/)).toBeTruthy();
    later(7_000);
    expect(screen.getByText(/Recording 0:07 of 0:30/)).toBeTruthy();

    stop();
    await flush();
    expect(mic.state.stopped).toBe(1);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.audio.type).toBe("audio/webm;codecs=opus");
    expect(screen.getByText("Working out what was said…")).toBeTruthy();

    await t.calls[0]!.answer({ ok: true, text: "add loo roll", status: 200 });
    expect(heardBox().value).toBe("add loo roll");
    fireEvent.input(heardBox(), { target: { value: "add loo roll and milk" } });
    expect(heardBox().value).toBe("add loo roll and milk");
  });

  it("stops by itself at 30 seconds", async () => {
    const mic = fakeMic();
    const t = fakeTranscribe();
    render(<AddBox csrf="c" mic start={mic.start} transcribe={t.transcribe} send={fakeSend().send} />);
    speak();
    await flush();
    later((MIC_MAX_SECONDS - 1) * 1000);
    expect(mic.state.stopped).toBe(0);
    later(1_000);
    await flush();
    expect(mic.state.stopped).toBe(1);
    expect(t.calls).toHaveLength(1);
  });

  it("Add sends the heard words through voice-add and shows where they went", async () => {
    const { s } = await recordAndHear("add loo roll");
    fireEvent.click(screen.getAllByRole("button", { name: "Add" }).find((b) => b.closest(".micbox"))!);
    expect(s.calls[0]).toMatchObject({ action: "voice-add", body: { text: "add loo roll" } });
    s.calls[0]!.answer({ ok: true, outcome: "done", added: [{ title: "Loo roll", where: "Shopping", date: null, check: false }] });
    expect(screen.queryByLabelText("Heard:")).toBeNull();
    expect(screen.getByText("Loo roll → Shopping")).toBeTruthy();
  });

  it("keeps the heard words if the add fails", async () => {
    const { s } = await recordAndHear("add loo roll");
    fireEvent.keyDown(heardBox(), { key: "Enter" });
    s.calls[0]!.answer({ ok: false, outcome: "failed" });
    expect(heardBox().value).toBe("add loo roll");
  });

  it("Cancel closes it without adding", async () => {
    const { s } = await recordAndHear("add loo roll");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Heard:")).toBeNull();
    expect(s.calls).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Speak" })).toBeTruthy();
  });

  it.each([
    ["the mic is refused", "refuse", MIC_MESSAGES.noMic],
    ["speech-to-text fails", 503, MIC_MESSAGES.failed],
    ["the clip is too big", 413, MIC_MESSAGES.tooLong],
    ["there have been too many", 429, MIC_MESSAGES.tooMany],
    ["the network is down", 0, MIC_MESSAGES.failed],
    ["nothing was heard", "empty", MIC_MESSAGES.nothing],
  ] as const)("falls back to the typed box with a message when %s", async (_why, how, message) => {
    const mic = fakeMic({ refuse: how === "refuse" });
    const t = fakeTranscribe();
    render(<AddBox csrf="c" mic start={mic.start} transcribe={t.transcribe} send={fakeSend().send} />);
    speak();
    await flush();
    if (how !== "refuse") {
      stop();
      await flush();
      await t.calls[0]!.answer(how === "empty" ? { ok: true, text: "  ", status: 200 } : { ok: false, text: "", status: how });
    }
    expect(screen.getByText(message)).toBeTruthy();
    expect(document.activeElement!.id).toBe(DRAFT_ID);
    expect(screen.queryByLabelText("Heard:")).toBeNull();
    expect(screen.getByRole("button", { name: "Speak" })).toBeTruthy();
  });

  it("holds off the page's refresh while recording, sending and showing what it heard", async () => {
    const mic = fakeMic();
    const t = fakeTranscribe();
    const { container } = render(
      <div class="island-root">
        <AddBox csrf="c" mic start={mic.start} transcribe={t.transcribe} send={fakeSend().send} />
      </div>,
    );
    expect(quiet()).toBe(true);
    speak();
    await flush();
    expect(container.querySelector(".micbox")).toBeTruthy();
    expect(quiet()).toBe(false);
    stop();
    await flush();
    expect(quiet()).toBe(false);
    await t.calls[0]!.answer({ ok: true, text: "add loo roll", status: 200 });
    heardBox().blur();
    expect(quiet()).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(quiet()).toBe(true);
  });

  it("lets the microphone go if the island goes away while recording", async () => {
    const mic = fakeMic();
    const { unmount } = render(<AddBox csrf="c" mic start={mic.start} transcribe={fakeTranscribe().transcribe} send={fakeSend().send} />);
    later(100); // a frame, so Preact's effects have run
    speak();
    await flush();
    unmount();
    later(100); // Preact 11 runs effect cleanups on the next frame too
    expect(mic.state.cancelled).toBe(1);
  });
});

describe("the mic on Shopping", () => {
  it("sits by Add, adds through voice-add, and refreshes the list when Shopping has something new", async () => {
    const mic = fakeMic();
    const t = fakeTranscribe();
    const s = fakeSend();
    render(<Shopping csrf="c" empty="Nothing." rows={[]} deleted={[]} mic send={s.send} start={mic.start} transcribe={t.transcribe} />);
    expect(screen.getByRole("button", { name: "Speak" }).closest("form")!.getAttribute("action")).toBe("/board/shopping/add");
    speak();
    await flush();
    stop();
    await flush();
    await t.calls[0]!.answer({ ok: true, text: "loo roll and milk", status: 200 });
    fireEvent.click(screen.getAllByRole("button", { name: "Add" }).find((b) => b.closest(".micbox"))!);
    expect(s.calls[0]).toMatchObject({ action: "voice-add", body: { text: "loo roll and milk" } });
    s.calls[0]!.answer({
      ok: true,
      outcome: "done",
      added: [
        { title: "Loo roll", where: "Shopping", date: null, check: false },
        { title: "Milk", where: "Shopping", date: null, check: false },
      ],
    });
    expect(screen.getByText("Milk → Shopping")).toBeTruthy();
    later(2_000);
    expect(window.fbBoard!.refresh).toHaveBeenCalledTimes(1);
  });

  it("falls back to Shopping's own box", async () => {
    const t = fakeTranscribe();
    render(<Shopping csrf="c" empty="Nothing." rows={[]} deleted={[]} mic send={fakeSend().send} start={fakeMic().start} transcribe={t.transcribe} />);
    speak();
    await flush();
    stop();
    await flush();
    await t.calls[0]!.answer({ ok: false, text: "", status: 503 });
    expect(screen.getByText(MIC_MESSAGES.failed)).toBeTruthy();
    expect(document.activeElement!.id).toBe("add-item");
  });
});

describe("startRecording", () => {
  class FakeRecorder {
    static supported = new Set(MIME_TYPES);
    static isTypeSupported = (t: string) => FakeRecorder.supported.has(t);
    static last: FakeRecorder | null = null;
    state: "inactive" | "recording" = "inactive";
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: ((e: Event) => void) | null = null;
    constructor(
      readonly stream: unknown,
      readonly options: { mimeType: string },
    ) {
      FakeRecorder.last = this;
    }
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["abc"]) });
      this.onstop?.(new Event("stop"));
    }
  }
  let track: { stop: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    track = { stop: vi.fn() };
    FakeRecorder.supported = new Set(MIME_TYPES);
    vi.stubGlobal("MediaRecorder", FakeRecorder);
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [track] })) },
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("records Opus in WebM and lets the mic go once stopped", async () => {
    const rec = await startRecording();
    expect(FakeRecorder.last!.options.mimeType).toBe("audio/webm;codecs=opus");
    expect(track.stop).not.toHaveBeenCalled();
    const clip = await rec.stop();
    expect(clip.type).toBe("audio/webm;codecs=opus");
    expect(clip.size).toBe(3);
    expect(track.stop).toHaveBeenCalled();
  });

  it("falls back to plain WebM, and refuses without any WebM", async () => {
    FakeRecorder.supported = new Set(["audio/webm"]);
    await startRecording();
    expect(FakeRecorder.last!.options.mimeType).toBe("audio/webm");
    FakeRecorder.supported = new Set(["audio/mp4"]);
    await expect(startRecording()).rejects.toThrow();
  });

  it("lets the mic go on cancel", async () => {
    const rec = await startRecording();
    rec.cancel();
    expect(track.stop).toHaveBeenCalled();
  });
});
