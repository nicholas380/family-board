/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Heard, Send, Transcribe } from "../../src/board/islands/api.js";
import { Items } from "../../src/board/islands/Items.js";
import { MIC_MESSAGES, type StartRecording } from "../../src/board/islands/Mic.js";
import { cancelRefresh, quiet } from "../../src/board/islands/refresh.js";
import type { RowView } from "../../src/board/shared.js";

/** Voice input for the Change and Note boxes on rows (#109). The mic and speech-to-text are faked. */

beforeEach(() => {
  vi.useFakeTimers();
  window.fbBoard = { refresh: vi.fn() };
});
afterEach(() => {
  cleanup();
  cancelRefresh();
  vi.useRealTimers();
  delete window.fbBoard;
});

const flush = () => act(async () => void (await Promise.resolve()));

const row: RowView = {
  kind: "event", id: "pe1", anchor: "event-pe1", title: "Swimming", proposed: false, meta: "Fri 27 · 14:00–15:00", late: false,
  who: "Jo", colour: "#000", doer: null, doerColour: "", notes: [], confirm: false, dismiss: false, note: true, delete: false,
  claimHref: null, claimed: false, about: null, aboutColour: "", changeHref: "/board/change?kind=event&id=pe1&back=",
};

function setup(options: { mic?: boolean; refuse?: boolean } = {}) {
  const sent: { action: string }[] = [];
  const send: Send = (action) => void sent.push({ action });
  const answers: ((h: Heard) => Promise<void>)[] = [];
  const transcribe: Transcribe = (_a, _c, done) => void answers.push((h) => act(() => done(h)));
  const state = { started: 0 };
  const start: StartRecording = () => {
    if (options.refuse) return Promise.reject(new Error("denied"));
    state.started++;
    return Promise.resolve({ stop: () => Promise.resolve(new Blob(["x"], { type: "audio/webm" })), cancel: () => {} });
  };
  const container = document.body.appendChild(document.createElement("div"));
  container.className = "island-root";
  render(<Items csrf="c" rows={[row]} empty="" send={send} mic={options.mic ?? true} start={start} transcribe={transcribe} />, { container });
  return { sent, answers, state };
}

/** Taps a row's title to open its tray of actions (#151). */
const openTray = (title: string) => fireEvent.click(screen.getByRole("button", { name: title }));

async function dictate(answers: ((h: Heard) => Promise<void>)[], h: Heard) {
  fireEvent.click(screen.getByRole("button", { name: "Speak" }));
  await flush();
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  await flush();
  expect(screen.getByText("Working out what was said…")).toBeTruthy();
  await answers[answers.length - 1]!(h);
}

describe("Speak in the Change box", () => {
  it("puts the words in the box, adds nothing, and leaves Preview to the person", async () => {
    const { sent, answers } = setup();
    openTray("Swimming");
    fireEvent.click(screen.getByRole("button", { name: "Change: Swimming" }));
    await dictate(answers, { ok: true, text: "half an hour later", status: 200 });
    const box = screen.getByLabelText("Change Swimming") as HTMLTextAreaElement;
    expect(box.value).toBe("half an hour later");
    expect(screen.queryByText(/Heard:/)).toBeNull();
    expect(sent).toHaveLength(0);
    // Editable, and spoken words add to what's typed.
    fireEvent.input(box, { target: { value: "half an hour later," } });
    await dictate(answers, { ok: true, text: "at the other pool", status: 200 });
    expect(box.value).toBe("half an hour later, at the other pool");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(sent.map((s) => s.action)).toEqual(["change-preview"]);
  });

  it("falls back to the typed box with a plain message", async () => {
    const { answers } = setup();
    openTray("Swimming");
    fireEvent.click(screen.getByRole("button", { name: "Change: Swimming" }));
    await dictate(answers, { ok: false, text: "", status: 500 });
    expect(screen.getByText(MIC_MESSAGES.failed)).toBeTruthy();
    expect((screen.getByLabelText("Change Swimming") as HTMLTextAreaElement).value).toBe("");
  });

  it("says so when the microphone can't be used", async () => {
    setup({ refuse: true });
    openTray("Swimming");
    fireEvent.click(screen.getByRole("button", { name: "Change: Swimming" }));
    fireEvent.click(screen.getByRole("button", { name: "Speak" }));
    await flush();
    expect(screen.getByText(MIC_MESSAGES.noMic)).toBeTruthy();
  });

  it("holds the page's refresh off while recording", async () => {
    setup();
    openTray("Swimming");
    fireEvent.click(screen.getByRole("button", { name: "Change: Swimming" }));
    fireEvent.click(screen.getByRole("button", { name: "Speak" }));
    await flush();
    expect(quiet(document)).toBe(false);
  });
});

describe("Speak in the Note box", () => {
  it("puts the words in the box, limited to 500 characters, and saves nothing", async () => {
    const { sent, answers } = setup();
    openTray("Swimming");
    fireEvent.click(screen.getByText("Note"));
    await dictate(answers, { ok: true, text: "x".repeat(700), status: 200 });
    const box = screen.getByLabelText("Note on Swimming") as HTMLTextAreaElement;
    expect(box.value).toHaveLength(500);
    expect(sent).toHaveLength(0);
  });
});

describe("without the mic", () => {
  it("has no Speak unless the server offers it", () => {
    setup({ mic: false });
    openTray("Swimming");
    fireEvent.click(screen.getByRole("button", { name: "Change: Swimming" }));
    expect(screen.queryByRole("button", { name: "Speak" })).toBeNull();
  });
});
