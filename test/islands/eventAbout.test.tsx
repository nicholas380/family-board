/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, describe, expect, it } from "vitest";
import type { Send } from "../../src/board/islands/api.js";
import { Items } from "../../src/board/islands/Items.js";
import type { ApiResult, Person, RowView } from "../../src/board/shared.js";

/** "Who's it about?" as a tick-each-then-Done picker on an event row (#132). */

const HOUSEHOLD: Person[] = [
  { name: "Jo", colour: "#2448B8" },
  { name: "Robin", colour: "#B4481B" },
  { name: "Sam", colour: "#2E6B4F" },
];

const row = (over: Partial<RowView> = {}): RowView => ({
  kind: "event", id: "e1", anchor: "event-e1", title: "Nativity", proposed: false,
  meta: "14:00", late: false, who: null, colour: "", doer: null, doerColour: "", notes: [],
  confirm: false, dismiss: false, note: true, delete: false, claimHref: null, claimed: false, about: null, aboutColour: "", changeHref: null,
  aboutHref: "/board/about?kind=event&id=e1&back=", whoColours: [],
  ...over,
});

function fakeSend() {
  const calls: { action: string; body: Record<string, string>; answer: (r: ApiResult) => void }[] = [];
  const send: Send = (action, body, _csrf, done) => {
    calls.push({ action, body, answer: (r) => act(() => done(r)) });
  };
  return { send, calls };
}

const show = (r: RowView, send: Send) => render(<Items csrf="tok" empty="" rows={[r]} aboutPeople={HOUSEHOLD} send={send} />);

afterEach(cleanup);

/** Taps a row's title to open its tray of actions (#151). */
const openTray = (title: string) => fireEvent.click(screen.getByRole("button", { name: title }));

describe("Who's it about? picker", () => {
  it("ticks several names, then Done sends them, shows each colour at once, and offers Undo", () => {
    const { send, calls } = fakeSend();
    const { container } = show(row(), send);
    openTray("Nativity");
    fireEvent.click(screen.getByText("Who's it about"));
    fireEvent.click(screen.getByText("Jo"));
    fireEvent.click(screen.getByText("Robin"));
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByText("Done"));
    expect(calls[0]).toMatchObject({ action: "about", body: { kind: "event", id: "e1", names: "Jo,Robin" } });
    expect(container.querySelector(".who")!.textContent).toBe("Jo, Robin");
    expect(container.querySelectorAll(".who .dot")).toHaveLength(2);
    calls[0]!.answer({ ok: true, outcome: "done", undo: { action: "unabout", id: "e1", kind: "event" } });
    fireEvent.click(screen.getByText("Undo"));
    expect(calls[1]).toMatchObject({ action: "unabout", body: { kind: "event", id: "e1" } });
    expect(container.querySelector(".who")).toBeNull();
    calls[1]!.answer({ ok: true, outcome: "done" });
    openTray("Nativity");
    expect(screen.getByText("Who's it about")).toBeTruthy();
  });

  it("starts with the current names ticked, and Nobody in particular clears them", () => {
    const { send, calls } = fakeSend();
    show(row({ who: "Jo, Sam", about: "Jo, Sam", colour: "#2448B8", whoColours: ["#2448B8", "#2E6B4F"] }), send);
    openTray("Nativity");
    fireEvent.click(screen.getByText("Who's it about"));
    expect(screen.getByRole("button", { name: "Jo", pressed: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sam", pressed: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Robin", pressed: false })).toBeTruthy();
    fireEvent.click(screen.getByText("Nobody in particular"));
    expect(calls[0]).toMatchObject({ action: "about", body: { names: "" } });
  });

  it("puts the row back, with the board's message, if it's refused", () => {
    const { send, calls } = fakeSend();
    const { container } = show(row(), send);
    openTray("Nativity");
    fireEvent.click(screen.getByText("Who's it about"));
    fireEvent.click(screen.getByText("Jo"));
    fireEvent.click(screen.getByText("Done"));
    calls[0]!.answer({ ok: false, outcome: "not-allowed" });
    expect(container.querySelector(".who")).toBeNull();
    expect(screen.getByText("That can't be done from the board.")).toBeTruthy();
  });

  it("closes on a tap outside, but not on a tap inside", () => {
    show(row(), fakeSend().send);
    openTray("Nativity");
    fireEvent.click(screen.getByText("Who's it about"));
    fireEvent.mouseDown(screen.getByText("Jo"));
    expect(screen.getByRole("group", { name: "Who's Nativity about?" })).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("group")).toBeNull();
    openTray("Nativity");
    fireEvent.click(screen.getByText("Who's it about"));
    fireEvent.touchStart(document.body, { touches: [{ clientX: 1, clientY: 1 }] });
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("a sideways drag while the picker is open doesn't confirm or dismiss the row", () => {
    const { send, calls } = fakeSend();
    const { container } = show(row({ proposed: true, confirm: true, dismiss: true }), send);
    openTray("Nativity");
    fireEvent.click(screen.getByText("Who's it about"));
    const li = container.querySelector("li")!;
    fireEvent.touchStart(li, { touches: [{ clientX: 200, clientY: 200 }] });
    fireEvent.touchMove(li, { touches: [{ clientX: 400, clientY: 200 }] });
    fireEvent.touchEnd(li, { touches: [] });
    expect(container.querySelector(".swipe-label")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("Undo refused because someone changed it since says so, not 'since the preview'", () => {
    const { send, calls } = fakeSend();
    show(row(), send);
    openTray("Nativity");
    fireEvent.click(screen.getByText("Who's it about"));
    fireEvent.click(screen.getByText("Jo"));
    fireEvent.click(screen.getByText("Done"));
    calls[0]!.answer({ ok: true, outcome: "done", undo: { action: "unabout", id: "e1", kind: "event" } });
    fireEvent.click(screen.getByText("Undo"));
    calls[1]!.answer({ ok: false, outcome: "stale" });
    expect(screen.getByText("Someone changed who it's about since, so it was left as it is.")).toBeTruthy();
  });

  it("without the household it's a plain link to the page", () => {
    const { container } = render(<Items csrf="tok" empty="" rows={[row()]} send={fakeSend().send} />);
    openTray("Nativity");
    expect(container.querySelector('a[href^="/board/about?"]')).toBeTruthy();
  });
});
