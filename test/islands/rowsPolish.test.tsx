/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Send } from "../../src/board/islands/api.js";
import { Items } from "../../src/board/islands/Items.js";
import { cancelRefresh, REFRESH_AFTER_CONFIRM_MS } from "../../src/board/islands/refresh.js";
import { claimedRow, releasedRow } from "../../src/board/islands/rows.js";
import { canSwipe, SWIPE_MIN_PX, swipeAction, swipeLabel } from "../../src/board/islands/swipe.js";
import type { ApiResult, ItemsProps, Person, RowView } from "../../src/board/shared.js";

/** Calendar list rows, swipe labels, the refresh after Confirm, and the inline "I'll do it" picker. */

function row(over: Partial<RowView> = {}): RowView {
  return {
    kind: "task", id: "t1", anchor: "task-t1", title: "Sign the form", proposed: false,
    meta: "", late: false, who: null, colour: "#000", doer: null, doerColour: "", notes: [],
    confirm: false, dismiss: false, note: true, delete: false, claimHref: null, claimed: false, about: null, aboutColour: "", changeHref: null,
    ...over,
  };
}

const ROWS = {
  "Proposed task Family Board made": row({ proposed: true, confirm: true, dismiss: true, note: false }),
  "Proposed task without the service marker": row({ proposed: true, confirm: true, dismiss: false, note: false }),
  "plain task": row(),
  "Family Board suggestion (event)": row({ kind: "event", proposed: true, confirm: true, dismiss: true }),
  "plain event": row({ kind: "event" }),
  "Shopping item": row({ note: false, delete: true }),
};

function fakeSend() {
  const calls: { action: string; body: Record<string, string>; answer: (r: ApiResult) => void }[] = [];
  const send: Send = (action, body, _csrf, done) => {
    calls.push({ action, body, answer: (r) => act(() => done(r)) });
  };
  return { send, calls };
}

/** Renders inside .island-root, as the islands are on the page. */
function show(props: Omit<ItemsProps, "csrf" | "empty"> & { send: Send }) {
  const root = document.createElement("div");
  root.className = "island-root";
  document.body.appendChild(root);
  return render(<Items csrf="tok" empty="Nothing." {...props} />, { container: root });
}

const touch = (el: Element, type: "touchStart" | "touchMove" | "touchEnd", x: number, y = 200) =>
  fireEvent[type](el, { touches: type === "touchEnd" ? [] : [{ clientX: x, clientY: y }] });

afterEach(() => {
  cleanup();
  cancelRefresh();
  vi.useRealTimers();
  delete window.fbBoard;
  document.body.innerHTML = "";
});

/** Taps a row's title to open its tray of actions (#151). */
const openTray = (title: string) => fireEvent.click(screen.getByRole("button", { name: title }));

describe("swipe labels", () => {
  const expected: Record<keyof typeof ROWS, [string | null, string | null]> = {
    "Proposed task Family Board made": ["Confirm", "Dismiss"],
    "Proposed task without the service marker": ["Confirm", null],
    "plain task": ["Done", null],
    "Family Board suggestion (event)": ["Confirm", "Dismiss"],
    "plain event": [null, null],
    "Shopping item": ["Done", "Delete"],
  };
  for (const [name, r] of Object.entries(ROWS) as [keyof typeof ROWS, RowView][]) {
    it(`says what letting go does on a ${name}`, () => {
      expect([swipeLabel(r, 40), swipeLabel(r, -40)]).toEqual(expected[name]);
      // Exactly what swipeAction would do.
      for (const dx of [SWIPE_MIN_PX, -SWIPE_MIN_PX]) {
        const action = swipeAction(r, dx, 0);
        expect(swipeLabel(r, dx) === null).toBe(action === null);
        expect(swipeLabel(r, dx) !== null).toBe(canSwipe(r, dx));
      }
    });
  }

  it("fades a label in behind the row, fully once past the swipe distance", () => {
    const { container } = show({ rows: [ROWS["Proposed task Family Board made"]], send: fakeSend().send });
    const li = container.querySelector("li")!;
    touch(li, "touchStart", 200);
    touch(li, "touchMove", 240);
    const label = container.querySelector(".swipe-label")!;
    expect(label.textContent).toBe("Confirm");
    expect(label.className).toContain("left");
    expect(li.className).toContain("swiping");
    expect(li.className).not.toContain("swipe-ready");
    expect((container.querySelector(".row-slide") as HTMLElement).style.transform).toBe("translateX(40px)");
    touch(li, "touchMove", 200 + SWIPE_MIN_PX + 5);
    expect(li.className).toContain("swipe-ready");
    touch(li, "touchMove", 200 - SWIPE_MIN_PX - 5);
    expect(container.querySelector(".swipe-label")!.textContent).toBe("Dismiss");
    expect(container.querySelector(".swipe-label")!.className).toContain("right");
    touch(li, "touchEnd", 200 - SWIPE_MIN_PX - 5);
    expect(container.querySelector(".swipe-label")).toBeNull();
  });

  it("shows no label and doesn't move where it can't be swiped", () => {
    const { container } = show({ rows: [ROWS["plain task"]], send: fakeSend().send });
    const li = container.querySelector("li")!;
    touch(li, "touchStart", 200);
    touch(li, "touchMove", 200 - SWIPE_MIN_PX - 20);
    expect(container.querySelector(".swipe-label")).toBeNull();
    expect((container.querySelector(".row-slide") as HTMLElement).style.transform).toBe("");
    expect(li.className).not.toContain("swiping");
  });
});

describe("refresh after Confirm", () => {
  let refresh: ReturnType<typeof vi.fn<() => void>>;
  beforeEach(() => {
    vi.useFakeTimers();
    refresh = vi.fn<() => void>();
    window.fbBoard = { refresh };
  });

  const suggestion = ROWS["Proposed task Family Board made"];

  it("refreshes the tab about 2 seconds after a confirm goes through", () => {
    const { send, calls } = fakeSend();
    show({ rows: [suggestion], send });
    fireEvent.click(screen.getByText("Confirm"));
    calls[0]!.answer({ ok: true, outcome: "done" });
    act(() => {
      vi.advanceTimersByTime(REFRESH_AFTER_CONFIRM_MS - 1);
    });
    expect(refresh).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes after a change is applied, though its Undo is showing, and again after the Undo", () => {
    const { send, calls } = fakeSend();
    const changeable = row({ changeHref: "/board/change?kind=task&id=t1&back=" });
    show({ rows: [changeable], send });
    openTray(changeable.title);
    fireEvent.click(screen.getByLabelText("Change: " + changeable.title));
    fireEvent.input(screen.getByLabelText("Change " + changeable.title), { target: { value: "tomorrow" } });
    fireEvent.click(screen.getByText("Preview"));
    calls[0]!.answer({ ok: true, outcome: "done", preview: { token: "tok", lines: [{ label: "Due", from: "a", to: "b" }], also: "" } });
    fireEvent.click(screen.getByText("Apply"));
    calls[1]!.answer({ ok: true, outcome: "done", undo: { action: "change-undo", id: "u1" } });
    act(() => {
      vi.advanceTimersByTime(REFRESH_AFTER_CONFIRM_MS);
    });
    expect(refresh).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByText("Undo"));
    calls[2]!.answer({ ok: true, outcome: "done" });
    act(() => {
      vi.advanceTimersByTime(REFRESH_AFTER_CONFIRM_MS);
    });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("doesn't refresh after a failed confirm", () => {
    const { send, calls } = fakeSend();
    show({ rows: [suggestion], send });
    fireEvent.click(screen.getByText("Confirm"));
    calls[0]!.answer({ ok: false, outcome: "failed" });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it("waits while another row's action is on its way, then while its Undo shows", () => {
    const { send, calls } = fakeSend();
    show({ rows: [suggestion, row({ id: "t2", anchor: "task-t2", title: "Milk" })], send });
    fireEvent.click(screen.getByText("Confirm"));
    fireEvent.click(screen.getByLabelText("Done: Milk"));
    calls[0]!.answer({ ok: true, outcome: "done" });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(refresh).not.toHaveBeenCalled();

    calls[1]!.answer({ ok: true, outcome: "done", undo: { action: "undo", id: "t2" } });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByLabelText("Undo: Milk")).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();

    // Undone: nothing is showing or on its way any more.
    fireEvent.click(screen.getByLabelText("Undo: Milk"));
    calls[2]!.answer({ ok: true, outcome: "done" });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("I'll do it, inline", () => {
  const PEOPLE: Person[] = [
    { name: "Sam", colour: "#2E6FB5" },
    { name: "Alex", colour: "#2E8B57" },
  ];
  const claimable = row({ claimHref: "/board/claim?kind=task&id=t1&back=" });

  it("opens a picker in the row, one button per person, and closes on × or a tap outside", () => {
    show({ rows: [claimable], people: PEOPLE, send: fakeSend().send });
    openTray("Sign the form");
    fireEvent.click(screen.getByText("I'll do it"));
    expect(screen.getByRole("group", { name: "Who's doing Sign the form?" })).toBeTruthy();
    expect(screen.getByText("Sam")).toBeTruthy();
    expect(screen.getByText("Alex")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Close"));
    expect(screen.queryByRole("group")).toBeNull();

    openTray("Sign the form");
    fireEvent.click(screen.getByText("I'll do it"));
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("group")).toBeNull();
    openTray("Sign the form");
    fireEvent.click(screen.getByText("I'll do it"));
    fireEvent.touchStart(document.body, { touches: [{ clientX: 1, clientY: 1 }] });
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("sends the claim and shows who at once", () => {
    const { send, calls } = fakeSend();
    const { container } = show({ rows: [claimable], people: PEOPLE, send });
    openTray("Sign the form");
    fireEvent.click(screen.getByText("I'll do it"));
    fireEvent.click(screen.getByText("Alex"));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ action: "claim", body: { kind: "task", id: "t1", name: "Alex" } });
    expect(container.querySelector(".who")!.textContent).toBe("Alex");
    calls[0]!.answer({ ok: true, outcome: "done" });
    expect(screen.getByText("Alex is doing this.")).toBeTruthy();
    openTray("Sign the form");
    expect(screen.queryByText("I'll do it")).toBeNull();
    expect(screen.getByText("Change who")).toBeTruthy();
  });

  it("goes back as it was, with a message, if the claim is refused", () => {
    const { send, calls } = fakeSend();
    const { container } = show({ rows: [claimable], people: PEOPLE, send });
    openTray("Sign the form");
    fireEvent.click(screen.getByText("I'll do it"));
    fireEvent.click(screen.getByText("Sam"));
    calls[0]!.answer({ ok: false, outcome: "not-allowed" });
    expect(container.querySelector(".who")).toBeNull();
    openTray("Sign the form");
    expect(screen.getByText("I'll do it")).toBeTruthy();
    expect(screen.getByText("That can't be done from the board.")).toBeTruthy();
  });

  it("keeps who it's about as the label and adds who's doing it", () => {
    const { send, calls } = fakeSend();
    const aboutJo = row({ claimHref: "/board/claim?kind=task&id=t1&back=", who: "Jo", colour: "#AA0000", about: "Jo", aboutColour: "#AA0000" });
    const { container } = show({ rows: [aboutJo], people: PEOPLE, send });
    openTray("Sign the form");
    fireEvent.click(screen.getByText("I'll do it"));
    fireEvent.click(screen.getByText("Sam"));
    expect(container.querySelector(".who")!.textContent).toBe("Jo");
    expect((container.querySelector(".who .dot") as HTMLElement).style.background).toBe("rgb(170, 0, 0)");
    expect(container.querySelector(".doer")!.textContent).toBe("Sam's doing it");
    expect((container.querySelector(".doer .dot") as HTMLElement).style.background).toBe("rgb(46, 111, 181)");
    calls[0]!.answer({ ok: true, outcome: "done" });
    expect(container.querySelector(".doer")!.textContent).toBe("Sam's doing it");
  });

  it("takes the doer off again if the claim is refused", () => {
    const { send, calls } = fakeSend();
    const aboutJo = row({ claimHref: "/board/claim?kind=task&id=t1&back=", who: "Jo", colour: "#AA0000", about: "Jo", aboutColour: "#AA0000" });
    const { container } = show({ rows: [aboutJo], people: PEOPLE, send });
    openTray("Sign the form");
    fireEvent.click(screen.getByText("I'll do it"));
    fireEvent.click(screen.getByText("Sam"));
    calls[0]!.answer({ ok: false, outcome: "failed" });
    expect(container.querySelector(".doer")).toBeNull();
    expect(container.querySelector(".who")!.textContent).toBe("Jo");
    openTray("Sign the form");
    expect(screen.getByText("I'll do it")).toBeTruthy();
  });

  it("works out a claimed row as the server will", () => {
    const sam = PEOPLE[0]!;
    expect(claimedRow(row({ who: "Jo", colour: "#A00", about: "Jo", aboutColour: "#A00" }), sam)).toMatchObject({ who: "Jo", colour: "#A00", doer: "Sam", doerColour: "#2E6FB5", claimed: true });
    expect(claimedRow(row({ who: null }), sam)).toMatchObject({ who: "Sam", colour: "#2E6FB5", doer: null, doerColour: "" });
    expect(claimedRow(row({ who: "Sam", colour: "#2E6FB5" }), sam)).toMatchObject({ who: "Sam", doer: null });
  });

  describe("changing who (#110)", () => {
    const HREF = "/board/claim?kind=task&id=t1&back=";
    const samsOnJo = () =>
      row({ claimHref: HREF, claimed: true, who: "Jo", colour: "#AA0000", about: "Jo", aboutColour: "#AA0000", doer: "Sam", doerColour: "#2E6FB5" });

    it("makes the doer line tappable, marks who it is, and moves the claim to the other person", () => {
      const { send, calls } = fakeSend();
      const { container } = show({ rows: [samsOnJo()], people: PEOPLE, send });
      openTray("Sign the form");
      expect(screen.queryByText("I'll do it")).toBeNull();
      fireEvent.click(container.querySelector("button.doer")!);
      expect(screen.getByRole("button", { name: "Sam", pressed: true })).toBeTruthy();
      fireEvent.click(screen.getByText("Alex"));
      expect(calls[0]).toMatchObject({ action: "claim", body: { kind: "task", id: "t1", name: "Alex" } });
      expect(container.querySelector(".doer")!.textContent).toBe("Alex's doing it");
      expect(container.querySelector(".who")!.textContent).toBe("Jo");
      calls[0]!.answer({ ok: true, outcome: "done" });
      expect(screen.getByText("Alex is doing this.")).toBeTruthy();
    });

    it("lets go with Nobody: the row goes back to unclaimed and \"I'll do it\" returns", () => {
      const { send, calls } = fakeSend();
      const { container } = show({ rows: [samsOnJo()], people: PEOPLE, send });
      fireEvent.click(container.querySelector("button.doer")!);
      fireEvent.click(screen.getByText("Nobody"));
      expect(calls[0]!.body).toEqual({ kind: "task", id: "t1", release: "1" });
      expect(container.querySelector(".doer")).toBeNull();
      expect(container.querySelector(".who")!.textContent).toBe("Jo");
      calls[0]!.answer({ ok: true, outcome: "done" });
      expect(screen.getByText("Nobody's doing this now.")).toBeTruthy();
      openTray("Sign the form");
      expect(screen.getByText("I'll do it")).toBeTruthy();
    });

    it("on a task about nobody, 'Change who' opens the picker and Nobody clears the label", () => {
      const { send, calls } = fakeSend();
      const mine = row({ claimHref: HREF, claimed: true, who: "Sam", colour: "#2E6FB5" });
      const { container } = show({ rows: [mine], people: PEOPLE, send });
      openTray("Sign the form");
      fireEvent.click(screen.getByText("Change who"));
      expect(screen.getByRole("button", { name: "Sam", pressed: true })).toBeTruthy();
      fireEvent.click(screen.getByText("Nobody"));
      expect(container.querySelector(".who")).toBeNull();
      expect(calls[0]!.body).toMatchObject({ release: "1" });
    });

    it("choosing who it already is sends nothing; a refusal puts the row back", () => {
      const { send, calls } = fakeSend();
      const { container } = show({ rows: [samsOnJo()], people: PEOPLE, send });
      fireEvent.click(container.querySelector("button.doer")!);
      fireEvent.click(screen.getByRole("button", { name: "Sam", pressed: true }));
      expect(calls).toHaveLength(0);
      fireEvent.click(container.querySelector("button.doer")!);
      fireEvent.click(screen.getByText("Nobody"));
      calls[0]!.answer({ ok: false, outcome: "failed" });
      expect(container.querySelector(".doer")!.textContent).toBe("Sam's doing it");
    });

    it("works out a released row", () => {
      expect(releasedRow(samsOnJo())).toMatchObject({ who: "Jo", colour: "#AA0000", doer: null, claimed: false });
      expect(releasedRow(row({ claimed: true, who: "Sam", colour: "#2E6FB5" }))).toMatchObject({ who: null, colour: "", claimed: false });
    });
  });

  it("falls back to the claim page link if it has nobody to offer", () => {
    show({ rows: [claimable], send: fakeSend().send });
    openTray("Sign the form");
    expect(screen.getByText("I'll do it").getAttribute("href")).toBe("/board/claim?kind=task&id=t1&back=");
  });
});

describe("Calendar list rows in the island", () => {
  it("confirms and dismisses a Family Board suggestion, and notes any event", () => {
    const { send, calls } = fakeSend();
    show({
      rows: [
        row({ kind: "event", id: "e1", anchor: "event-e1", title: "Disco", proposed: true, confirm: true, dismiss: true }),
        row({ kind: "event", id: "e2", anchor: "event-e2", title: "Nativity" }),
      ],
      send,
    });
    expect(screen.queryByLabelText("Dismiss: Nativity")).toBeNull();
    fireEvent.click(screen.getByLabelText("Dismiss: Disco"));
    expect(calls[0]).toMatchObject({ action: "dismiss", body: { kind: "event", id: "e1" } });
    openTray("Nativity");
    fireEvent.click(screen.getByLabelText("Add a note: Nativity"));
    fireEvent.input(screen.getByLabelText("Note on Nativity"), { target: { value: "Leave by 13:30" } });
    fireEvent.click(screen.getByText("Save note"));
    expect(calls[1]).toMatchObject({ action: "note", body: { kind: "event", id: "e2", text: "Leave by 13:30" } });
  });
});
