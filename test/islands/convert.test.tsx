/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, describe, expect, it } from "vitest";
import type { Send } from "../../src/board/islands/api.js";
import { Items } from "../../src/board/islands/Items.js";
import type { ApiResult, RowView } from "../../src/board/shared.js";

/** "Make it an event" / "Make it a task" in the row (#162): no page of its own with JavaScript. */

const row = (over: Partial<RowView> = {}): RowView => ({
  kind: "task", id: "t1", anchor: "task-t1", title: "Dentist", proposed: false,
  meta: "", late: false, who: null, colour: "", doer: null, doerColour: "", notes: [],
  confirm: false, dismiss: false, note: false, delete: false, claimHref: null, claimed: false, about: null, aboutColour: "", changeHref: null,
  convertHref: "/board/convert?kind=task&id=t1&back=/tasks",
  ...over,
});
const eventRow = row({ kind: "event", id: "e1", anchor: "event-e1", title: "Bin day", convertHref: "/board/convert?kind=event&id=e1&back=/calendar" });

function fakeSend() {
  const calls: { action: string; body: Record<string, string>; answer: (r: ApiResult) => void }[] = [];
  const send: Send = (action, body, _csrf, done) => {
    calls.push({ action, body, answer: (r) => act(() => done(r)) });
  };
  return { send, calls };
}

const show = (r: RowView, send: Send) => render(<Items csrf="tok" empty="" rows={[r]} send={send} />);
const preview = { lines: [{ label: "Becomes", value: "A task in Home" }], original: "The event is deleted from the calendar.", stamp: "a".repeat(32), input: { project: "Home" } };

afterEach(cleanup);

describe("making an event into a task, in the row", () => {
  it("picks the list in the row, previews, converts, then Undo puts it back", () => {
    const { send, calls } = fakeSend();
    show(eventRow, send);
    fireEvent.click(screen.getByRole("button", { name: "Bin day" }));
    fireEvent.click(screen.getByRole("button", { name: "Make it a task: Bin day" }));
    expect(calls[0]).toMatchObject({ action: "convert-start", body: { kind: "event", id: "e1" } });
    calls[0]!.answer({ ok: true, outcome: "done", convertStart: { date: null, startTime: null, projects: ["Admin", "Home", "Kids"] } });

    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    expect(calls[1]).toMatchObject({ action: "convert-preview", body: { kind: "event", id: "e1", project: "Home" } });
    calls[1]!.answer({ ok: true, outcome: "done", convertPreview: preview });
    expect(screen.getByText("A task in Home")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Make it a task" }));
    expect(calls[2]).toMatchObject({ action: "convert", body: { kind: "event", id: "e1", project: "Home", stamp: "a".repeat(32) } });
    calls[2]!.answer({ ok: true, outcome: "done", id: "t9", undo: { action: "unconvert", id: "t9", kind: "task" } });
    expect(screen.getByText("Made into a task.")).toBeTruthy();
    expect(window.location.search).toBe("?msg=converted-task&unconvert=t9&kind=task");

    fireEvent.click(screen.getByRole("button", { name: "Undo: Bin day" }));
    expect(calls[3]).toMatchObject({ action: "unconvert", body: { kind: "task", id: "t9" } });
    calls[3]!.answer({ ok: true, outcome: "done" });
    expect(screen.getByText("Put back as it was.")).toBeTruthy();
    expect(window.location.search).toBe("");
  });

  it("says why when it can't be converted", () => {
    const { send, calls } = fakeSend();
    show(eventRow, send);
    fireEvent.click(screen.getByRole("button", { name: "Bin day" }));
    fireEvent.click(screen.getByRole("button", { name: "Make it a task: Bin day" }));
    calls[0]!.answer({ ok: false, outcome: "not-allowed", reason: "It repeats, so it can't be converted on the board." });
    expect(screen.getByText("It repeats, so it can't be converted on the board.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Home" })).toBeNull();
  });
});

describe("making a task into an event, in the row", () => {
  it("starts from the due day and time, and sends the times only when given", () => {
    const { send, calls } = fakeSend();
    const { container } = show(row(), send);
    fireEvent.click(screen.getByRole("button", { name: "Dentist" }));
    fireEvent.click(screen.getByRole("button", { name: "Make it an event: Dentist" }));
    calls[0]!.answer({ ok: true, outcome: "done", convertStart: { date: "2026-11-26", startTime: null, projects: [] } });
    const day = container.querySelector('input[type="date"]') as HTMLInputElement;
    expect(day.value).toBe("2026-11-26");
    fireEvent.submit(day.form!);
    expect(calls[1]).toMatchObject({ action: "convert-preview", body: { kind: "task", id: "t1", date: "2026-11-26" } });
    expect(calls[1]!.body).not.toHaveProperty("startTime");
    calls[1]!.answer({ ok: false, outcome: "not-understood", reason: "Pick a day. An end time needs a start time before it." });
    expect(screen.getByText("Pick a day. An end time needs a start time before it.")).toBeTruthy();
  });

  it("goes back to the form if the item changed since the preview", () => {
    const { send, calls } = fakeSend();
    const { container } = show(row(), send);
    fireEvent.click(screen.getByRole("button", { name: "Dentist" }));
    fireEvent.click(screen.getByRole("button", { name: "Make it an event: Dentist" }));
    calls[0]!.answer({ ok: true, outcome: "done", convertStart: { date: "2026-11-26", startTime: "15:30", projects: [] } });
    fireEvent.submit((container.querySelector('input[type="date"]') as HTMLInputElement).form!);
    expect(calls[1]!.body).toMatchObject({ startTime: "15:30" });
    calls[1]!.answer({ ok: true, outcome: "done", convertPreview: { ...preview, input: { date: "2026-11-26", startTime: "15:30" } } });
    fireEvent.click(screen.getByRole("button", { name: "Make it an event" }));
    calls[2]!.answer({ ok: false, outcome: "stale" });
    expect(screen.getByText("This changed since the preview. Please try again.")).toBeTruthy();
    expect(container.querySelector('input[type="date"]')).not.toBeNull();
  });
});
