/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, describe, expect, it } from "vitest";
import type { Send } from "../../src/board/islands/api.js";
import { Items } from "../../src/board/islands/Items.js";
import { cancelRefresh } from "../../src/board/islands/refresh.js";
import { charactersLeft, cleanNote } from "../../src/board/islands/note.js";
import { SWIPE_MIN_PX, swipeAction } from "../../src/board/islands/swipe.js";
import type { ApiResult, RowView } from "../../src/board/shared.js";

afterEach(() => {
  cleanup();
  cancelRefresh();
});

/** Taps a row's title to open its tray of actions (#151). */
const openTray = (title: string) => fireEvent.click(screen.getByRole("button", { name: title }));

function row(over: Partial<RowView> = {}): RowView {
  return {
    kind: "task", id: "t1", anchor: "task-t1", title: "Sign the form", proposed: false,
    meta: "due today", late: false, who: null, colour: "#000", doer: null, doerColour: "", notes: [],
    confirm: false, dismiss: false, note: true, delete: false, claimHref: null, claimed: false, about: null, aboutColour: "", changeHref: null,
    ...over,
  };
}

/** A send that waits: each call is kept until the test answers it. */
function fakeSend() {
  const calls: { action: string; body: Record<string, string>; csrf: string; answer: (r: ApiResult) => void }[] = [];
  const send: Send = (action, body, csrf, done) => {
    calls.push({ action, body, csrf, answer: (r) => act(() => done(r)) });
  };
  return { send, calls };
}

const touch = (el: Element, type: "touchStart" | "touchMove" | "touchEnd", x: number, y: number) =>
  fireEvent[type](el, { touches: type === "touchEnd" ? [] : [{ clientX: x, clientY: y }] });

function swipe(el: Element, dx: number, dy = 0) {
  touch(el, "touchStart", 200, 200);
  touch(el, "touchMove", 200 + dx / 2, 200 + dy / 2);
  touch(el, "touchMove", 200 + dx, 200 + dy);
  touch(el, "touchEnd", 200 + dx, 200 + dy);
}

describe("swipe thresholds", () => {
  const sorting = row({ proposed: true, confirm: true, dismiss: true });
  it("needs at least the full distance", () => {
    expect(swipeAction(row(), SWIPE_MIN_PX - 1, 0)).toBeNull();
    expect(swipeAction(row(), SWIPE_MIN_PX, 0)).toBe("complete");
  });
  it("ignores a swipe that's more of a scroll", () => {
    expect(swipeAction(row(), 150, 80)).toBeNull();
    expect(swipeAction(row(), 150, 70)).toBe("complete");
  });
  it("confirms a Proposed item going right, dismisses going left", () => {
    expect(swipeAction(sorting, 120, 0)).toBe("confirm");
    expect(swipeAction(sorting, -120, 0)).toBe("dismiss");
  });
  it("only does what the row's buttons do", () => {
    expect(swipeAction(row(), -200, 0)).toBeNull();
    expect(swipeAction(row({ kind: "event" }), 200, 0)).toBeNull();
    expect(swipeAction(row({ delete: true }), -200, 0)).toBe("delete");
  });
});

describe("note length", () => {
  it("trims, and refuses empty or over 500 characters", () => {
    expect(cleanNote("  leave by 3  ")).toBe("leave by 3");
    expect(cleanNote("   ")).toBeNull();
    expect(cleanNote("x".repeat(500))).toBe("x".repeat(500));
    expect(cleanNote("x".repeat(501))).toBeNull();
    expect(charactersLeft("x".repeat(499))).toBe("1 left");
  });
});

describe("items island", () => {
  it("ticks a task off at once, then offers Undo once the server agrees", () => {
    const { send, calls } = fakeSend();
    render(<Items csrf="tok" empty="Nothing." rows={[row()]} send={send} />);
    fireEvent.click(screen.getByLabelText("Done: Sign the form"));
    expect(screen.getByText("Done.")).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ action: "complete", body: { kind: "task", id: "t1" }, csrf: "tok" });
    expect(screen.queryByText("Undo")).toBeNull();

    calls[0]!.answer({ ok: true, outcome: "done", undo: { action: "undo", id: "t1" } });
    fireEvent.click(screen.getByText("Undo"));
    expect(calls[1]).toMatchObject({ action: "undo", body: { kind: "task", id: "t1" } });
    calls[1]!.answer({ ok: true, outcome: "done" });
    expect(screen.getByLabelText("Done: Sign the form")).toBeTruthy();
  });

  it("rolls a tick back with a message when the server says no", () => {
    const { send, calls } = fakeSend();
    render(<Items csrf="tok" empty="Nothing." rows={[row()]} send={send} />);
    fireEvent.click(screen.getByLabelText("Done: Sign the form"));
    calls[0]!.answer({ ok: false, outcome: "not-found" });
    expect(screen.getByLabelText("Done: Sign the form")).toBeTruthy();
    expect(screen.getByText("That item isn't there any more.")).toBeTruthy();
  });

  it("confirms at once and rolls back if refused", () => {
    const { send, calls } = fakeSend();
    const { container } = render(<Items csrf="tok" empty="" rows={[row({ proposed: true, confirm: true, dismiss: true })]} send={send} />);
    fireEvent.click(screen.getByText("Confirm"));
    expect(screen.queryByText("Confirm")).toBeNull();
    expect(container.querySelector(".row.proposed")).toBeNull();
    calls[0]!.answer({ ok: false, outcome: "failed" });
    expect(screen.getByText("Confirm")).toBeTruthy();
    expect(container.querySelector(".row.proposed")).not.toBeNull();
    expect(screen.getByText("Something went wrong. Please try again.")).toBeTruthy();
  });

  it("dismisses at once, and puts it back if refused", () => {
    const { send, calls } = fakeSend();
    render(<Items csrf="tok" empty="" rows={[row({ proposed: true, confirm: true, dismiss: true })]} send={send} />);
    fireEvent.click(screen.getByLabelText("Dismiss: Sign the form"));
    expect(screen.getByText("Dismissed.")).toBeTruthy();
    calls[0]!.answer({ ok: false, outcome: "not-allowed" });
    expect(screen.getByLabelText("Dismiss: Sign the form")).toBeTruthy();
    expect(screen.getByText("That can't be done from the board.")).toBeTruthy();
  });

  it("ignores a second press while the first is on its way", () => {
    const { send, calls } = fakeSend();
    const { container } = render(<Items csrf="tok" empty="" rows={[row({ proposed: true, confirm: true, dismiss: true })]} send={send} />);
    fireEvent.click(screen.getByText("Confirm"));
    const tick = screen.getByLabelText("Done: Sign the form") as HTMLButtonElement;
    expect(tick.disabled).toBe(true);
    fireEvent.click(tick);
    swipe(container.querySelector("li")!, SWIPE_MIN_PX + 50);
    expect(calls).toHaveLength(1);
  });

  it("swipes right to complete and left to dismiss, but not a short or steep swipe", () => {
    const { send, calls } = fakeSend();
    const { container } = render(
      <Items csrf="tok" empty="" rows={[row(), row({ id: "t2", anchor: "task-t2", title: "Book", proposed: true, confirm: true, dismiss: true })]} send={send} />,
    );
    const [first, second] = Array.from(container.querySelectorAll("li"));
    swipe(first!, SWIPE_MIN_PX - 20);
    swipe(first!, SWIPE_MIN_PX + 20, 90);
    expect(calls).toHaveLength(0);
    swipe(first!, SWIPE_MIN_PX + 20);
    expect(calls.map((c) => c.action)).toEqual(["complete"]);
    swipe(second!, -(SWIPE_MIN_PX + 20));
    expect(calls.map((c) => [c.action, c.body.id])).toEqual([["complete", "t1"], ["dismiss", "t2"]]);
  });

  it("writes a note in place, up to 500 characters", () => {
    const { send, calls } = fakeSend();
    render(<Items csrf="tok" empty="" rows={[row()]} send={send} />);
    openTray("Sign the form");
    fireEvent.click(screen.getByText("Note"));
    const box = screen.getByLabelText("Note on Sign the form") as HTMLTextAreaElement;
    expect(box.maxLength).toBe(500);
    const save = screen.getByText("Save note") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.input(box, { target: { value: "   " } });
    expect(save.disabled).toBe(true);
    fireEvent.input(box, { target: { value: " Leave by 3 " } });
    expect(screen.getByText("488 left")).toBeTruthy();
    fireEvent.click(save);
    expect(calls[0]).toMatchObject({ action: "note", body: { kind: "task", id: "t1", text: "Leave by 3" } });
    expect(screen.getByText("Note: Leave by 3")).toBeTruthy();
    calls[0]!.answer({ ok: true, outcome: "done" });
    expect(screen.getByText("Note added.")).toBeTruthy();
    expect(screen.queryByLabelText("Note on Sign the form")).toBeNull();
  });

  it("keeps the note and reopens the box if it couldn't be saved", () => {
    const { send, calls } = fakeSend();
    render(<Items csrf="tok" empty="" rows={[row()]} send={send} />);
    openTray("Sign the form");
    fireEvent.click(screen.getByText("Note"));
    fireEvent.input(screen.getByLabelText("Note on Sign the form"), { target: { value: "Leave by 3" } });
    fireEvent.click(screen.getByText("Save note"));
    calls[0]!.answer({ ok: false, outcome: "failed" });
    expect(screen.queryByText("Note: Leave by 3")).toBeNull();
    expect((screen.getByLabelText("Note on Sign the form") as HTMLTextAreaElement).value).toBe("Leave by 3");
    expect(screen.getByText("Something went wrong. Please try again.")).toBeTruthy();
  });

  it("keeps I'll do it as a link to the claim page", () => {
    render(<Items csrf="tok" empty="" rows={[row({ claimHref: "/board/claim?kind=task&id=t1&back=" })]} send={fakeSend().send} />);
    openTray("Sign the form");
    expect(screen.getByText("I'll do it").getAttribute("href")).toBe("/board/claim?kind=task&id=t1&back=");
  });

  it("opens the whole write-up behind the title, even with no actions (#200)", () => {
    const details = "Consent for the trip.\nReturn by Friday with £5.";
    const { container } = render(
      <Items csrf="tok" empty="" rows={[row({ note: false, meta: "due fri 27 · Consent for the trip…", metaWhen: "due fri 27", details })]} send={fakeSend().send} />,
    );
    expect(screen.queryByText(/Return by Friday/)).toBeNull();
    openTray("Sign the form");
    const tray = screen.getByRole("group", { name: "What to do with Sign the form" });
    expect(tray.querySelector(".details")!.textContent).toBe(details);
    expect(tray.querySelectorAll(".btn")).toHaveLength(0);
    // The note isn't shown twice while the tray is open: the row keeps only its date.
    expect(container.querySelector(".meta")!.textContent).toBe("due fri 27");
    openTray("Sign the form");
    expect(container.querySelector(".meta")!.textContent).toBe("due fri 27 · Consent for the trip…");
  });

  it("links to the original email from the tray, even with no actions (#198)", () => {
    const href = "/board/original?kind=task&id=t1&back=";
    render(<Items csrf="tok" empty="" rows={[row({ note: false, original: { href, label: "Original email" } })]} send={fakeSend().send} />);
    openTray("Sign the form");
    const link = screen.getByRole("link", { name: "Original email: Sign the form" });
    expect(link.getAttribute("href")).toBe(href);
    expect(link.getAttribute("class")).toBe("btn link");
  });

  it("links to the original shared file from the tray, even with no actions (#199)", () => {
    const href = "/board/original/shared?kind=task&id=t1&back=";
    render(<Items csrf="tok" empty="" rows={[row({ note: false, originalFile: { href, label: "Original PDF" } })]} send={fakeSend().send} />);
    openTray("Sign the form");
    const link = screen.getByRole("link", { name: "Original PDF: Sign the form" });
    expect(link.getAttribute("href")).toBe(href);
    expect(link.getAttribute("class")).toBe("btn link");
  });

  it("keeps the actions behind the title, one row's tray open at a time (#151)", () => {
    const claimable = row({ claimHref: "/board/claim?kind=task&id=t1&back=", changeHref: "/board/change?kind=task&id=t1&back=" });
    const other = row({ id: "t2", anchor: "task-t2", title: "Buy stamps" });
    const { container } = render(<Items csrf="tok" empty="" rows={[claimable, other]} send={fakeSend().send} />);
    // Nothing but the tick on the row until the title is tapped.
    expect(screen.queryByText("Note")).toBeNull();
    expect(screen.queryByText("I'll do it")).toBeNull();
    openTray("Sign the form");
    const tray = screen.getByRole("group", { name: "What to do with Sign the form" });
    expect(Array.from(tray.querySelectorAll(".btn")).map((b) => b.textContent)).toEqual(["I'll do it", "Note", "Change"]);
    expect(screen.getByRole("button", { name: "Sign the form" }).getAttribute("aria-expanded")).toBe("true");
    // Another row's title closes this tray and opens that one.
    openTray("Buy stamps");
    expect(screen.queryByRole("group", { name: "What to do with Sign the form" })).toBeNull();
    expect(screen.getByRole("group", { name: "What to do with Buy stamps" })).toBeTruthy();
    // Tapping the same title again closes it.
    openTray("Buy stamps");
    expect(container.querySelector(".tray")).toBeNull();
    // A tray button opens its box in the tray's place; tapping the title closes the box.
    openTray("Sign the form");
    fireEvent.click(screen.getByText("Note"));
    expect(container.querySelector(".tray")).toBeNull();
    expect(screen.getByLabelText("Note on Sign the form")).toBeTruthy();
    openTray("Sign the form");
    expect(screen.queryByLabelText("Note on Sign the form")).toBeNull();
  });

  it("has no tray on a row with nothing behind its title", () => {
    render(<Items csrf="tok" empty="" rows={[row({ note: false })]} send={fakeSend().send} />);
    expect(screen.queryByRole("button", { name: "Sign the form" })).toBeNull();
    expect(screen.getByText("Sign the form").tagName).toBe("SPAN");
  });
});

describe("Keep or Remove on a task already done (#104)", () => {
  for (const [button, action] of [["Confirm", "confirm"], ["Dismiss", "dismiss"]] as const) {
    it(`says "This was already done" on ${action}`, () => {
      const { send, calls } = fakeSend();
      render(<Items csrf="c" rows={[row({ proposed: true, confirm: true, dismiss: true })]} empty="" people={[]} send={send} />);
      fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${button}`) }));
      expect(calls[0]!.action).toBe(action);
      calls[0]!.answer({ ok: true, outcome: "already-done" });
      expect(screen.getByText("This was already done.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /^Undo/ })).toBeNull();
    });
  }
});
