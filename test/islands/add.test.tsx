/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddBox, FADE_MS, LINE_MS, resetAddBox } from "../../src/board/islands/AddBox.js";
import type { Send } from "../../src/board/islands/api.js";
import { cancelRefresh } from "../../src/board/islands/refresh.js";
import { addedLine, DRAFT_ID, type ApiResult } from "../../src/board/shared.js";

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

function fakeSend() {
  const calls: { action: string; body: Record<string, string>; timeoutMs?: number; answer: (r: ApiResult) => void }[] = [];
  const send: Send = (action, body, _csrf, done, options) => {
    calls.push({ action, body, timeoutMs: options?.timeoutMs, answer: (r) => act(() => done(r)) });
  };
  return { send, calls };
}

const box = () => screen.getByLabelText("Say or type what to add") as HTMLInputElement;
const type = (text: string) => fireEvent.input(box(), { target: { value: text } });
const add = () => fireEvent.click(screen.getByRole("button", { name: "Add" }));
const later = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

const LOO_ROLL = { title: "Loo roll", where: "Shopping", date: null, check: false };
const PE_KIT = { title: "PE kit reminder", where: "Kids", date: "2026-11-27", check: true };

describe("addedLine", () => {
  it("says where it went, the day, and whether to check it", () => {
    expect(addedLine(LOO_ROLL)).toBe("Loo roll → Shopping");
    expect(addedLine(PE_KIT)).toBe("PE kit reminder → Kids, Fri 27 Nov (check it in the Inbox)");
    expect(addedLine({ title: "Party", where: "calendar", date: "2026-11-28", check: false })).toBe("Party → calendar, Sat 28 Nov");
  });
});

describe("Home's add box island", () => {
  it("sends the words, clears the box, shows a line per item, and fades it after 30 seconds", () => {
    const { send, calls } = fakeSend();
    render(<AddBox csrf="c" send={send} />);
    expect(box().id).toBe(DRAFT_ID);
    type("  add loo roll and a PE kit reminder   for Friday ");
    add();
    expect(calls[0]).toMatchObject({ action: "voice-add", body: { text: "add loo roll and a PE kit reminder for Friday" } });
    expect(calls[0]!.timeoutMs).toBeGreaterThanOrEqual(55_000);
    expect(screen.getByRole("button", { name: "Adding…" })).toBeTruthy();

    calls[0]!.answer({ ok: true, outcome: "done", added: [LOO_ROLL, PE_KIT] });
    expect(box().value).toBe("");
    expect(screen.getByText("Loo roll → Shopping")).toBeTruthy();
    expect(screen.getByText("PE kit reminder → Kids, Fri 27 Nov (check it in the Inbox)")).toBeTruthy();
    const line = document.querySelector(".addline")!;
    expect(line.className).toBe("addline");

    later(LINE_MS - FADE_MS);
    expect(document.querySelector(".addline")!.className).toBe("addline fade");
    later(FADE_MS);
    expect(document.querySelector(".addline")).toBeNull();
  });

  it("refreshes Home in place after anything but Shopping", () => {
    const { send, calls } = fakeSend();
    render(<AddBox csrf="c" send={send} />);
    type("PE kit for Friday");
    add();
    calls[0]!.answer({ ok: true, outcome: "done", added: [PE_KIT] });
    later(2_000);
    expect(window.fbBoard!.refresh).toHaveBeenCalledTimes(1);
  });

  it("a Shopping-only add moves nothing", () => {
    const { send, calls } = fakeSend();
    render(<AddBox csrf="c" send={send} />);
    type("loo roll");
    add();
    calls[0]!.answer({ ok: true, outcome: "done", added: [LOO_ROLL] });
    later(LINE_MS + 5_000);
    expect(window.fbBoard!.refresh).not.toHaveBeenCalled();
  });

  it("a failure keeps the words and shows the message", () => {
    const { send, calls } = fakeSend();
    render(<AddBox csrf="c" send={send} />);
    type("loo roll");
    add();
    calls[0]!.answer({ ok: false, outcome: "too-many", reason: "Too many adds in a row. Please try again later." });
    expect(box().value).toBe("loo roll");
    expect(screen.getByText("Too many adds in a row. Please try again later.")).toBeTruthy();
    expect(document.querySelector(".addline")).toBeNull();

    add();
    calls[1]!.answer({ ok: false, outcome: "failed" });
    expect(box().value).toBe("loo roll");
    expect(screen.getByText("Something went wrong. Please try again.")).toBeTruthy();
  });

  it("the line and half-typed words come back when the page is swapped in place", () => {
    const { send, calls } = fakeSend();
    const first = render(<AddBox csrf="c" send={send} />);
    type("loo roll");
    add();
    calls[0]!.answer({ ok: true, outcome: "done", added: [LOO_ROLL] });
    type("and bin bags");
    later(10_000);
    first.unmount();

    render(<AddBox csrf="c" send={send} />);
    expect(screen.getByText("Loo roll → Shopping")).toBeTruthy();
    expect(box().value).toBe("and bin bags");
    // It still fades at the same time as before.
    later(LINE_MS - 10_000);
    expect(document.querySelector(".addline")).toBeNull();
  });
});
