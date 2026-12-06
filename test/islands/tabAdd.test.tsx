/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Heard, Send, Transcribe } from "../../src/board/islands/api.js";
import type { Recording, StartRecording } from "../../src/board/islands/Mic.js";
import { cancelRefresh } from "../../src/board/islands/refresh.js";
import { resetTabAdd, TabAddBox } from "../../src/board/islands/TabAdd.js";
import { DRAFT_ID, type ApiResult } from "../../src/board/shared.js";

/** The Calendar and Tasks tabs' add box island (#144): preview first, then Add or Cancel. */

beforeEach(() => {
  vi.useFakeTimers();
  resetTabAdd();
  window.fbBoard = { refresh: vi.fn() };
});

afterEach(() => {
  cleanup();
  cancelRefresh();
  vi.useRealTimers();
  delete window.fbBoard;
});

function fakeSend() {
  const calls: { action: string; body: Record<string, string>; timeoutMs?: number; answer: (r: ApiResult) => void }[] = [];
  const send: Send = (action, body, _csrf, done, options) => {
    calls.push({ action, body, timeoutMs: options?.timeoutMs, answer: (r) => act(() => done(r)) });
  };
  return { send, calls };
}

const box = (label = "Add to the calendar") => screen.getByLabelText(label) as HTMLInputElement;
const type = (text: string, label?: string) => fireEvent.input(box(label), { target: { value: text } });
const buttons = (name: string) => screen.getAllByRole("button", { name }) as HTMLButtonElement[];
const flush = () => act(async () => void (await Promise.resolve()));

const PREVIEW: ApiResult = {
  ok: true,
  outcome: "done",
  tabAdd: { token: "tok123", items: [{ title: "Swimming", lines: ["Sat 28 Nov, 10:00", "At Leisure centre"] }] },
};

describe("A tab's add box island", () => {
  it("previews first, saves only on the preview's Add, then clears the box and says what was added", () => {
    const { send, calls } = fakeSend();
    render(<TabAddBox csrf="c" kind="event" send={send} />);
    expect(box().id).toBe(DRAFT_ID);
    type("  swimming Saturday   at 10 ");
    fireEvent.click(buttons("Add")[0]!);
    expect(calls[0]).toMatchObject({ action: "tab-add-preview", body: { kind: "event", text: "swimming Saturday at 10" } });
    expect(calls[0]!.timeoutMs).toBeGreaterThanOrEqual(55_000);

    calls[0]!.answer(PREVIEW);
    expect(screen.getByText("Swimming")).toBeTruthy();
    expect(screen.getByText(/Sat 28 Nov, 10:00/)).toBeTruthy();
    expect(document.querySelector(".notebox")).not.toBeNull();
    expect(calls).toHaveLength(1);

    // The preview's own Add.
    const addButtons = buttons("Add");
    fireEvent.click(addButtons[addButtons.length - 1]!);
    expect(calls[1]).toMatchObject({ action: "tab-add-apply", body: { id: "tok123" } });
    calls[1]!.answer({ ok: true, outcome: "done", added: [{ title: "Swimming", where: "calendar", date: "2026-11-28", check: false }] });
    expect(box().value).toBe("");
    expect(document.querySelector(".notebox")).toBeNull();
    expect(screen.getByText("Swimming → calendar, Sat 28 Nov")).toBeTruthy();
  });

  it("Cancel saves nothing and leaves the words to fix", () => {
    const { send, calls } = fakeSend();
    render(<TabAddBox csrf="c" kind="task" send={send} />);
    type("book the vet", "Add a task");
    fireEvent.click(buttons("Add")[0]!);
    calls[0]!.answer({ ok: true, outcome: "done", tabAdd: { token: "t", items: [{ title: "Book the vet", lines: ["Admin, no due date"] }] } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(calls).toHaveLength(1);
    expect(document.querySelector(".notebox")).toBeNull();
    expect(box("Add a task").value).toBe("book the vet");
  });

  it("says why when nothing could be made of the words, and keeps them", () => {
    const { send, calls } = fakeSend();
    render(<TabAddBox csrf="c" kind="event" send={send} />);
    type("swimming lessons");
    fireEvent.click(buttons("Add")[0]!);
    calls[0]!.answer({ ok: false, outcome: "not-understood", reason: "I couldn't find a day or date in that." });
    expect(screen.getByText("I couldn't find a day or date in that.")).toBeTruthy();
    expect(box().value).toBe("swimming lessons");
  });

  it("the mic's words go to the preview, and land in the box", async () => {
    const start: StartRecording = () =>
      Promise.resolve<Recording>({ stop: () => Promise.resolve(new Blob(["opus"], { type: "audio/webm" })), cancel: () => {} });
    const heard: ((h: Heard) => void)[] = [];
    const transcribe: Transcribe = (_audio, _csrf, done) => void heard.push(done);
    const { send, calls } = fakeSend();
    render(<TabAddBox csrf="c" kind="event" mic send={send} start={start} transcribe={transcribe} />);
    fireEvent.click(screen.getByRole("button", { name: "Speak" }));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await flush();
    await act(() => heard[0]!({ ok: true, text: "swimming Saturday at 10", status: 200 }));
    expect((screen.getByLabelText("Heard:") as HTMLInputElement).value).toBe("swimming Saturday at 10");
    // Add under "Heard:" asks for the preview; nothing is saved yet.
    const addButtons = buttons("Add");
    fireEvent.click(addButtons[addButtons.length - 1]!);
    expect(calls[0]).toMatchObject({ action: "tab-add-preview", body: { kind: "event", text: "swimming Saturday at 10" } });
    calls[0]!.answer(PREVIEW);
    expect(screen.queryByLabelText("Heard:")).toBeNull();
    expect(box().value).toBe("swimming Saturday at 10");
    expect(screen.getByText("Swimming")).toBeTruthy();
  });
});
