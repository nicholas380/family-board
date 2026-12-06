/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, describe, expect, it } from "vitest";
import type { Send } from "../../src/board/islands/api.js";
import { Items } from "../../src/board/islands/Items.js";
import { cancelRefresh } from "../../src/board/islands/refresh.js";
import type { ApiResult, RowView } from "../../src/board/shared.js";

afterEach(() => {
  cleanup();
  cancelRefresh();
});


/** Taps a row's title to open its tray of actions (#151). */
const openTray = (title: string) => fireEvent.click(screen.getByRole("button", { name: title }));
const row: RowView = {
  kind: "event", id: "pe1", anchor: "event-pe1", title: "Swimming", proposed: false, meta: "Fri 27 · 14:00–15:00", late: false,
  who: "Jo", colour: "#000", doer: null, doerColour: "", notes: [], confirm: false, dismiss: false, note: true, delete: false,
  claimHref: null, claimed: false, about: null, aboutColour: "", changeHref: "/board/change?kind=event&id=pe1&back=",
};

function fakeSend() {
  const calls: { action: string; body: Record<string, string>; answer: (r: ApiResult) => void }[] = [];
  const send: Send = (action, body, _csrf, done) => {
    calls.push({ action, body, answer: (r) => act(() => done(r)) });
  };
  return { send, calls };
}

const type = (text: string) => fireEvent.input(screen.getByLabelText("Change Swimming"), { target: { value: text } });

describe("Change in a row", () => {
  it("previews, applies, then offers Undo", () => {
    const { send, calls } = fakeSend();
    render(<Items csrf="c" rows={[row]} empty="" send={send} />);
    openTray("Swimming");
    fireEvent.click(screen.getByRole("button", { name: "Change: Swimming" }));
    expect((screen.getByLabelText("Change Swimming") as HTMLTextAreaElement).placeholder).toContain("starts half an hour later");
    type("half an hour later");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(calls[0]).toMatchObject({ action: "change-preview", body: { kind: "event", id: "pe1", text: "half an hour later" } });
    calls[0]!.answer({
      ok: true, outcome: "done",
      preview: { token: "tok1", lines: [{ label: "Time", from: "14:00", to: "14:30" }], also: "" },
    });
    expect(screen.getByText("14:30")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(calls[1]).toMatchObject({ action: "change-apply", body: { id: "tok1" } });
    calls[1]!.answer({ ok: true, outcome: "done", undo: { action: "change-undo", id: "undo1" } });
    expect(screen.getByText("Changed.")).toBeTruthy();
    expect(window.location.search).toBe("?msg=changed&changeundo=undo1");

    fireEvent.click(screen.getByRole("button", { name: "Undo the change: Swimming" }));
    expect(calls[2]).toMatchObject({ action: "change-undo", body: { id: "undo1" } });
    calls[2]!.answer({ ok: true, outcome: "done" });
    expect(screen.getByText("Put back as it was.")).toBeTruthy();
    expect(window.location.search).toBe("");
  });

  it("shows why when nothing can change, and keeps the box open", () => {
    const { send, calls } = fakeSend();
    render(<Items csrf="c" rows={[row]} empty="" send={send} />);
    openTray("Swimming");
    fireEvent.click(screen.getByRole("button", { name: "Change: Swimming" }));
    type("delete this");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    calls[0]!.answer({ ok: false, outcome: "not-understood", reason: "I can only change this item's title, date, time, place or details." });
    expect(screen.getByText("I can only change this item's title, date, time, place or details.")).toBeTruthy();
    expect(screen.getByLabelText("Change Swimming")).toBeTruthy();
  });

  it("says when the item changed since the preview", () => {
    const { send, calls } = fakeSend();
    render(<Items csrf="c" rows={[row]} empty="" send={send} />);
    openTray("Swimming");
    fireEvent.click(screen.getByRole("button", { name: "Change: Swimming" }));
    type("later");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    calls[0]!.answer({ ok: true, outcome: "done", preview: { token: "t", lines: [{ label: "Time", from: "14:00", to: "14:30" }], also: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    calls[1]!.answer({ ok: false, outcome: "stale" });
    expect(screen.getByText("This changed since the preview. Please try again.")).toBeTruthy();
  });

  it("isn't offered on a row that can't be changed", () => {
    render(<Items csrf="c" rows={[{ ...row, changeHref: null }]} empty="" send={fakeSend().send} />);
    openTray("Swimming");
    expect(screen.queryByRole("button", { name: "Change: Swimming" })).toBeNull();
  });
});
