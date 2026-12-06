/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, describe, expect, it } from "vitest";
import type { Send } from "../../src/board/islands/api.js";
import { Items } from "../../src/board/islands/Items.js";
import type { ApiResult, RowView } from "../../src/board/shared.js";

/** "Move to" a task between Admin, Home and Kids, from the row's tray (#168). */

const row = (over: Partial<RowView> = {}): RowView => ({
  kind: "task", id: "t1", anchor: "task-t1", title: "Renew passport", proposed: false,
  meta: "", late: false, who: null, colour: "", doer: null, doerColour: "", notes: [],
  confirm: false, dismiss: false, note: true, delete: false, claimHref: null, claimed: false, about: null, aboutColour: "", changeHref: null,
  project: "Home", moveHref: "/board/move?kind=task&id=t1&back=/tasks",
  ...over,
});

function fakeSend() {
  const calls: { action: string; body: Record<string, string>; answer: (r: ApiResult) => void }[] = [];
  const send: Send = (action, body, _csrf, done) => {
    calls.push({ action, body, answer: (r) => act(() => done(r)) });
  };
  return { send, calls };
}

const show = (r: RowView, send: Send) => render(<Items csrf="tok" empty="" rows={[r]} send={send} />);
const openTray = (title: string) => fireEvent.click(screen.getByRole("button", { name: title }));

afterEach(cleanup);

describe("Move to picker", () => {
  it("shows the three projects with the current one pressed, moves, then Undo moves it back", () => {
    const { send, calls } = fakeSend();
    show(row(), send);
    openTray("Renew passport");
    fireEvent.click(screen.getByText("Move to"));
    expect(screen.getByRole("button", { name: "Home", pressed: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Admin", pressed: false })).toBeTruthy();
    expect(screen.queryByText("Shopping")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Kids" }));
    expect(calls[0]).toMatchObject({ action: "move", body: { kind: "task", id: "t1", project: "Kids" } });
    calls[0]!.answer({ ok: true, outcome: "done", undo: { action: "unmove", id: "t1", kind: "task" } });
    expect(screen.getByText("Moved to Kids.")).toBeTruthy();
    fireEvent.click(screen.getByText("Undo"));
    expect(calls[1]).toMatchObject({ action: "unmove", body: { kind: "task", id: "t1" } });
    calls[1]!.answer({ ok: true, outcome: "done" });
    openTray("Renew passport");
    fireEvent.click(screen.getByText("Move to"));
    expect(screen.getByRole("button", { name: "Home", pressed: true })).toBeTruthy();
  });

  it("choosing where it is already sends nothing", () => {
    const { send, calls } = fakeSend();
    show(row(), send);
    openTray("Renew passport");
    fireEvent.click(screen.getByText("Move to"));
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    expect(calls).toHaveLength(0);
  });

  it("says so if the Undo is refused because someone moved it since", () => {
    const { send, calls } = fakeSend();
    show(row(), send);
    openTray("Renew passport");
    fireEvent.click(screen.getByText("Move to"));
    fireEvent.click(screen.getByRole("button", { name: "Admin" }));
    calls[0]!.answer({ ok: true, outcome: "done", undo: { action: "unmove", id: "t1", kind: "task" } });
    fireEvent.click(screen.getByText("Undo"));
    calls[1]!.answer({ ok: false, outcome: "stale" });
    expect(screen.getByText("Someone moved it again since, so it was left where it is.")).toBeTruthy();
  });

  it("isn't offered on a row without a project to move from", () => {
    const { send } = fakeSend();
    show(row({ moveHref: null, project: undefined, note: false }), send);
    expect(screen.queryByRole("button", { name: "Renew passport" })).toBeNull();
  });
});
