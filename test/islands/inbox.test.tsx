/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Heard, Send, Transcribe } from "../../src/board/islands/api.js";
import type { Recording, StartRecording } from "../../src/board/islands/Mic.js";
import { Inbox } from "../../src/board/islands/Inbox.js";
import { Items } from "../../src/board/islands/Items.js";
import { cancelRefresh } from "../../src/board/islands/refresh.js";
import { IDLE_MS, type ApiResult, type InboxRowView, type RowView } from "../../src/board/shared.js";

afterEach(() => {
  cleanup();
  cancelRefresh();
  vi.useRealTimers();
});

let n = 0;
function row(over: Partial<InboxRowView> = {}): InboxRowView {
  n++;
  return {
    type: "check-task", kind: "task", id: `t${n}`, anchor: `inbox-task-t${n}`, title: `Row ${n}`,
    question: "Added to Kids. Keep it?", change: "", who: "Jo", colour: "#000", where: "Kids",
    source: "Email: Letter · today 19:21", records: [], changeHref: null, keep: true, remove: true, done: false, seen: false,
    ...over,
  };
}
const fresh = (over: Partial<InboxRowView> = {}) =>
  row({ type: "new", question: "", keep: false, remove: false, seen: true, records: [`a${n + 1}`], ...over });

/** A send that waits: each call is kept until the test answers it. */
function fakeSend() {
  const calls: { action: string; body: Record<string, string>; answer: (r: ApiResult) => void }[] = [];
  const send: Send = (action, body, _csrf, done) => {
    calls.push({ action, body, answer: (r) => act(() => done(r)) });
  };
  return { send, calls };
}

const ok = (extra: Partial<ApiResult> = {}): ApiResult => ({ ok: true, outcome: "done", ...extra });

describe("the inbox island", () => {
  it("keeps a row at once, then says Kept with an Undo that puts it back", async () => {
    const { send, calls } = fakeSend();
    const r = row({ title: "Bring a bag" });
    render(<Inbox csrf="c" rows={[r]} mode="home" expanded={false} send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Keep: Bring a bag" }));
    expect(screen.getByText("Kept")).toBeTruthy();
    expect(calls[0]).toMatchObject({ action: "confirm", body: { kind: "task", id: r.id } });
    calls[0]!.answer(ok({ undo: { action: "unconfirm", id: r.id, kind: "task" } }));
    // The address carries the Undo, so the message bar offers it after a refresh.
    expect(window.location.search).toBe(`?msg=kept&unconfirm=${r.id}&kind=task`);

    fireEvent.click(screen.getByRole("button", { name: "Undo: Bring a bag" }));
    expect(calls[1]).toMatchObject({ action: "unconfirm", body: { kind: "task", id: r.id } });
    calls[1]!.answer(ok());
    expect(screen.getByText("Check new task")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Keep: Bring a bag" })).toBeTruthy();
    expect(window.location.search).toBe("");
  });

  it("puts a row back, with the message, when the service says no", () => {
    const { send, calls } = fakeSend();
    render(<Inbox csrf="c" rows={[row({ title: "Theirs" })]} mode="home" expanded={false} send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Remove: Theirs" }));
    expect(screen.getByText("Removed")).toBeTruthy();
    calls[0]!.answer({ ok: false, outcome: "not-allowed" });
    expect(screen.getByText("That can't be done from the board.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove: Theirs" })).toBeTruthy();
  });

  it("marks one row Seen, sending its records", () => {
    const { send, calls } = fakeSend();
    const r = fresh({ title: "Swimming kit", records: ["a1", "a2"] });
    render(<Inbox csrf="c" rows={[r]} mode="home" expanded={false} send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Seen: Swimming kit" }));
    expect(calls[0]).toMatchObject({ action: "inbox-seen", body: { records: "a1,a2" } });
    calls[0]!.answer(ok());
    expect(screen.queryByText("Swimming kit")).toBeNull();
    expect(screen.getByText("Nothing new. Family Board will put anything it adds or changes here.")).toBeTruthy();
  });

  it("'Seen all new' clears New and Changed only", () => {
    const { send, calls } = fakeSend();
    const rows = [row({ title: "Check me" }), fresh({ title: "New A", records: ["a1"] }), fresh({ type: "changed", title: "Changed B", records: ["a2"], change: "Time 18:00 → 17:30" })];
    render(<Inbox csrf="c" rows={rows} mode="home" expanded={false} send={send} />);
    expect(screen.getByText("1 needs you · 2 new or changed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Seen all new" }));
    expect(calls[0]).toMatchObject({ action: "inbox-seen-all", body: { records: "a1,a2" } });
    calls[0]!.answer(ok());
    expect(screen.getByText("Check me")).toBeTruthy();
    expect(screen.queryByText("New A")).toBeNull();
    expect(screen.queryByText("Changed B")).toBeNull();
    expect(screen.queryByRole("button", { name: "Seen all new" })).toBeNull();
  });

  it("shows 3 rows, all of them on Show all, and folds back after a while with no touches", () => {
    vi.useFakeTimers();
    const rows = [1, 2, 3, 4, 5].map((i) => row({ title: `Item ${i}` }));
    const { container } = render(<Inbox csrf="c" rows={rows} mode="home" expanded={false} send={fakeSend().send} />);
    const count = () => container.querySelectorAll(".irow").length;
    expect(count()).toBe(3);
    fireEvent.click(screen.getByRole("button", { name: "Show all 5" }));
    expect(count()).toBe(5);
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(count()).toBe(3);

    fireEvent.click(screen.getByRole("button", { name: "Show all 5" }));
    act(() => {
      vi.advanceTimersByTime(IDLE_MS - 1000);
    });
    // A touch starts the wait again.
    fireEvent.touchStart(document.body);
    act(() => {
      vi.advanceTimersByTime(IDLE_MS - 1000);
    });
    expect(count()).toBe(5);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(count()).toBe(3);
  });

  it("keeps Show all in the address, with a Keep's Undo, so a refresh in place keeps it (#124)", () => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/board");
    const { send, calls } = fakeSend();
    const rows = [1, 2, 3, 4, 5].map((i) => row({ title: `Item ${i}` }));
    render(<Inbox csrf="c" rows={rows} mode="home" expanded={false} send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Show all 5" }));
    expect(window.location.search).toBe("?inbox=all");

    fireEvent.click(screen.getByRole("button", { name: "Keep: Item 5" }));
    calls[0]!.answer(ok({ undo: { action: "unconfirm", id: rows[4]!.id, kind: "task" } }));
    expect(window.location.search).toBe(`?inbox=all&msg=kept&unconfirm=${rows[4]!.id}&kind=task`);
    fireEvent.click(screen.getByRole("button", { name: "Undo: Item 5" }));
    expect(window.location.search).toBe("?inbox=all");

    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(window.location.search).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Show all 5" }));
    act(() => {
      vi.advanceTimersByTime(IDLE_MS + 1000);
    });
    expect(window.location.search).toBe("");
  });

  it("starts in full when the page asked for everything", () => {
    const rows = [1, 2, 3, 4].map((i) => row({ title: `Item ${i}` }));
    const { container } = render(<Inbox csrf="c" rows={rows} mode="home" expanded send={fakeSend().send} />);
    expect(container.querySelectorAll(".irow")).toHaveLength(4);
  });

  it("offers Done on a 'Couldn't read' row, and Apply change and Ignore on a suggestion", () => {
    const { send, calls } = fakeSend();
    render(
      <Inbox
        csrf="c"
        rows={[row({ type: "couldnt-read", title: "Sort out: email", keep: false, remove: false, done: true }), row({ type: "suggested", title: "Party", keep: false, remove: false })]}
        mode="tasks"
        expanded
        send={send}
      />,
    );
    // To check on Tasks has no header.
    expect(screen.queryByText("Inbox")).toBeNull();
    expect((screen.getByRole("button", { name: "Apply change: Party" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Ignore: Party" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Done: Sort out: email" }));
    expect(calls[0]).toMatchObject({ action: "complete" });
  });
});

describe("a suggestion in the inbox island", () => {
  const suggestion = (over: Partial<InboxRowView> = {}) =>
    row({ type: "suggested", kind: "event", title: "Swimming", keep: false, remove: false, records: ["a1", "a2"], change: "Time 10:00 → 10:30", ...over });

  it("applies with the row's records, then says Changed with the change's Undo, and Undo doesn't bring the buttons back", () => {
    const { send, calls } = fakeSend();
    const { container } = render(<Inbox csrf="c" rows={[suggestion()]} mode="home" expanded={false} send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Apply change: Swimming" }));
    expect(calls[0]).toMatchObject({ action: "suggestion-apply", body: { records: "a1,a2" } });
    calls[0]!.answer(ok({ undo: { action: "change-undo", id: "tok1", kind: "event" } }));
    expect(container.querySelector(".ilabel")!.textContent).toBe("Changed");
    expect(screen.queryByRole("button", { name: "Apply change: Swimming" })).toBeNull();
    expect(window.location.search).toBe("?msg=changed&changeundo=tok1");

    fireEvent.click(screen.getByRole("button", { name: "Undo: Swimming" }));
    expect(calls[1]).toMatchObject({ action: "change-undo", body: { kind: "event", id: "tok1" } });
    calls[1]!.answer(ok());
    expect(container.querySelector(".ilabel")!.textContent).toBe("Put back");
    expect(screen.queryByRole("button", { name: "Apply change: Swimming" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo: Swimming" })).toBeNull();
  });

  it("puts the row back with the service's reason when Apply is refused", () => {
    const { send, calls } = fakeSend();
    render(<Inbox csrf="c" rows={[suggestion()]} mode="home" expanded={false} send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Apply change: Swimming" }));
    calls[0]!.answer({ ok: false, outcome: "stale", reason: "This event has changed since the suggestion, so nothing was changed." });
    expect(screen.getByText("This event has changed since the suggestion, so nothing was changed.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Apply change: Swimming" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("takes the row away on Ignore, and brings it back if Ignore fails", () => {
    const { send, calls } = fakeSend();
    const { container } = render(<Inbox csrf="c" rows={[suggestion(), suggestion({ title: "Party", records: ["a3"] })]} mode="home" expanded={false} send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Ignore: Swimming" }));
    expect(calls[0]).toMatchObject({ action: "suggestion-ignore", body: { records: "a1,a2" } });
    calls[0]!.answer(ok());
    expect(container.querySelectorAll(".irow")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Ignore: Party" }));
    calls[1]!.answer({ ok: false, outcome: "failed" });
    expect(screen.getByRole("button", { name: "Ignore: Party" })).toBeTruthy();
    expect(screen.getByText("Something went wrong. Please try again.")).toBeTruthy();
  });
});

describe("Change on an Inbox row", () => {
  it("opens the change box in the row", () => {
    const { send, calls } = fakeSend();
    render(<Inbox csrf="c" rows={[fresh({ title: "Nativity", kind: "event", changeHref: "/board/change?kind=event&id=e1&back=" })]} mode="home" expanded={false} send={send} />);
    fireEvent.click(screen.getByRole("button", { name: "Change: Nativity" }));
    fireEvent.input(screen.getByLabelText("Change Nativity"), { target: { value: "starts at 5.45" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(calls[0]).toMatchObject({ action: "change-preview", body: { kind: "event", text: "starts at 5.45" } });
  });

  it("has Speak on a To check row when the mic is set up (#144), and the heard words wait in the box", async () => {
    const start: StartRecording = () =>
      Promise.resolve<Recording>({ stop: () => Promise.resolve(new Blob(["opus"], { type: "audio/webm" })), cancel: () => {} });
    const heard: ((h: Heard) => void)[] = [];
    const transcribe: Transcribe = (_audio, _csrf, done) => void heard.push(done);
    const { send, calls } = fakeSend();
    const r = row({ title: "Sort out: swimming", changeHref: "/board/change?kind=task&id=t1&back=%2Ftasks" });
    render(<Inbox csrf="c" rows={[r]} mode="tasks" expanded mic send={send} start={start} transcribe={transcribe} />);
    fireEvent.click(screen.getByRole("button", { name: "Change: Sort out: swimming" }));
    fireEvent.click(screen.getByRole("button", { name: "Speak" }));
    await act(async () => void (await Promise.resolve()));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await act(async () => void (await Promise.resolve()));
    await act(() => heard[0]!({ ok: true, text: "due Friday", status: 200 }));
    expect((screen.getByLabelText("Change Sort out: swimming") as HTMLInputElement).value).toBe("due Friday");
    // Nothing is sent until the box's own button.
    expect(calls).toEqual([]);
  });

  it("has no Speak without the mic", () => {
    const r = row({ title: "Sort out: swimming", changeHref: "/board/change?kind=task&id=t1&back=%2Ftasks" });
    render(<Inbox csrf="c" rows={[r]} mode="tasks" expanded send={fakeSend().send} start={() => Promise.reject(new Error("no"))} />);
    fireEvent.click(screen.getByRole("button", { name: "Change: Sort out: swimming" }));
    expect(screen.queryByRole("button", { name: "Speak" })).toBeNull();
  });
});

describe("a task done some other way (#104)", () => {
  /** The same task as a row in a list on Home (the items island). */
  const listRow = (r: InboxRowView): RowView => ({
    kind: "task", id: r.id, anchor: `task-${r.id}`, title: r.title, proposed: true, meta: "", late: false, who: null,
    colour: "#000", doer: null, doerColour: "", notes: [], confirm: true, dismiss: true, note: true, delete: false,
    claimHref: null, claimed: false, about: null, aboutColour: "", changeHref: null,
  });

  it("takes the row away when the task is ticked in a list, and Undo of the tick brings it back as it was", () => {
    const { send, calls } = fakeSend();
    const bag = row({ title: "Bring a bag" });
    const other = row({ title: "Sign the form" });
    render(
      <>
        <Items csrf="c" rows={[listRow(bag)]} empty="" people={[]} send={send} />
        <Inbox csrf="c" rows={[bag, other]} mode="home" expanded={false} send={send} />
      </>,
    );
    expect(screen.getAllByText("Bring a bag")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Done: Bring a bag" }));
    expect(calls[0]).toMatchObject({ action: "complete", body: { id: bag.id } });
    calls[0]!.answer(ok({ undo: { action: "undo", id: bag.id } }));
    expect(screen.queryByRole("button", { name: "Keep: Bring a bag" })).toBeNull();
    expect(screen.getByRole("button", { name: "Keep: Sign the form" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Undo: Bring a bag" }));
    calls[1]!.answer(ok());
    expect(screen.getByRole("button", { name: "Keep: Bring a bag" })).toBeTruthy();
    expect(screen.getAllByText("Check new task")).toHaveLength(2);
  });

  it("leaves the row if the tick fails", () => {
    const { send, calls } = fakeSend();
    const bag = row({ title: "Bring a bag" });
    render(
      <>
        <Items csrf="c" rows={[listRow(bag)]} empty="" people={[]} send={send} />
        <Inbox csrf="c" rows={[bag]} mode="home" expanded={false} send={send} />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Done: Bring a bag" }));
    calls[0]!.answer({ ok: false, outcome: "failed" });
    expect(screen.getByRole("button", { name: "Keep: Bring a bag" })).toBeTruthy();
  });

  for (const button of ["Keep", "Remove"]) {
    it(`says "This was already done" on ${button} and the row goes`, () => {
      const { send, calls } = fakeSend();
      render(<Inbox csrf="c" rows={[row({ title: "Bring a bag" })]} mode="home" expanded={false} send={send} />);
      fireEvent.click(screen.getByRole("button", { name: `${button}: Bring a bag` }));
      calls[0]!.answer({ ok: true, outcome: "already-done" });
      expect(screen.getByText("This was already done.")).toBeTruthy();
      expect(screen.queryByText("Bring a bag")).toBeNull();
      expect(screen.queryByRole("button", { name: "Undo: Bring a bag" })).toBeNull();
    });
  }
});
