/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddBox, resetAddBox, useAdd } from "../../src/board/islands/AddBox.js";
import type { Send } from "../../src/board/islands/api.js";
import { cancelRefresh } from "../../src/board/islands/refresh.js";
import type { ApiResult, HeardChoice } from "../../src/board/shared.js";

/**
 * A change heard in Home's box (#80), on the island: the Change button's
 * preview, Apply and Undo, or "Which one?" first. Made-up data.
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

function fakeSend() {
  const calls: { action: string; body: Record<string, string>; answer: (r: ApiResult) => void }[] = [];
  const send: Send = (action, body, _csrf, done) => {
    calls.push({ action, body, answer: (r) => act(() => done(r)) });
  };
  return { send, calls };
}

const box = () => screen.getByLabelText("Say or type what to add") as HTMLInputElement;
const say = (text: string) => {
  fireEvent.input(box(), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
};
/** What main.tsx's fbIslands.busy() looks for, besides actions in flight. */
const busy = () => document.querySelector(".notebox, .addline, .micbox") !== null;

const choice = (o: Partial<HeardChoice> = {}): HeardChoice => ({
  kind: "event",
  id: "pe1",
  title: "Hockey match",
  when: "Sat 28 Nov 10:00",
  preview: { token: "tok1", lines: [{ label: "Place", from: "Home pitch", to: "Away" }], also: "" },
  ...o,
});

describe("a change heard in Home's box", () => {
  it("one item: shows its preview, Apply sends change-apply, then Undo for the change", () => {
    const { send, calls } = fakeSend();
    render(<AddBox csrf="c" send={send} />);
    say("the hockey on Saturday is now away");
    calls[0]!.answer({ ok: true, outcome: "done", added: [], choices: [choice()] });

    expect(screen.getByText("Hockey match")).toBeTruthy();
    expect(screen.getByText("Away")).toBeTruthy();
    expect(busy()).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(calls[1]).toMatchObject({ action: "change-apply", body: { kind: "event", id: "tok1" } });
    calls[1]!.answer({ ok: true, outcome: "done", undo: { action: "change-undo", id: "undo1" } });
    expect(screen.getByText("Changed.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Undo the change: Hockey match" }));
    expect(calls[2]).toMatchObject({ action: "change-undo", body: { id: "undo1" } });
  });

  it("several items: 'Which one?' with each title and day, then the picked one's preview", () => {
    const { send, calls } = fakeSend();
    render(<AddBox csrf="c" send={send} />);
    say("swimming is at 3 now");
    const sat = choice({ id: "a", title: "Swimming", when: "Sat 28 Nov 14:00", preview: { token: "ta", lines: [{ label: "Time", from: "14:00", to: "15:00" }], also: "" } });
    const sun = choice({ id: "b", title: "Swimming", when: "Sun 29 Nov 14:00", preview: { token: "tb", lines: [{ label: "Time", from: "14:00", to: "15:00" }], also: "" } });
    calls[0]!.answer({ ok: true, outcome: "done", added: [], choices: [sat, sun] });

    expect(screen.getByText("Which one?")).toBeTruthy();
    expect(busy()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Swimming · Sun 29 Nov 14:00" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(calls[1]).toMatchObject({ action: "change-apply", body: { id: "tb" } });
  });

  it("Cancel closes the preview without sending anything, and the page may refresh again", () => {
    const { send, calls } = fakeSend();
    render(<AddBox csrf="c" send={send} />);
    say("the hockey is now away");
    calls[0]!.answer({ ok: true, outcome: "done", added: [], choices: [choice()] });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(calls).toHaveLength(1);
    expect(busy()).toBe(false);
  });

  it("Apply refused (changed since): says why", () => {
    const { send, calls } = fakeSend();
    render(<AddBox csrf="c" send={send} />);
    say("the hockey is now away");
    calls[0]!.answer({ ok: true, outcome: "done", added: [], choices: [choice()] });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    calls[1]!.answer({ ok: false, outcome: "stale", reason: "It changed since. Try again." });
    expect(screen.getByText("It changed since. Try again.")).toBeTruthy();
  });

  it("nothing found: the words stay, with the reason", () => {
    const { send, calls } = fakeSend();
    render(<AddBox csrf="c" send={send} />);
    say("the cricket is now away");
    calls[0]!.answer({ ok: false, outcome: "not-understood", reason: "I couldn't find that on the board, so nothing has changed." });
    expect(box().value).toBe("the cricket is now away");
    expect(screen.getByText("I couldn't find that on the board, so nothing has changed.")).toBeTruthy();
  });

  it("a mixed request: the added line and the preview together", () => {
    const { send, calls } = fakeSend();
    render(<AddBox csrf="c" send={send} />);
    say("add squash balls, and the hockey is now away");
    calls[0]!.answer({ ok: true, outcome: "done", added: [{ title: "Squash balls", where: "Shopping", date: null, check: false }], choices: [choice()] });
    expect(screen.getByText("Squash balls → Shopping")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Apply" })).toBeTruthy();
  });
});

describe("Shopping's add", () => {
  it("says it's Shopping, so the server can refuse a change", () => {
    const { send, calls } = fakeSend();
    function Probe() {
      const add = useAdd("c", send, "shopping");
      return <button onClick={() => add.submit("the hockey is now away")}>go</button>;
    }
    render(<Probe />);
    fireEvent.click(screen.getByRole("button", { name: "go" }));
    expect(calls[0]!.body).toEqual({ text: "the hockey is now away", place: "shopping" });
  });
});
