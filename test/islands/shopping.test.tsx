/** @jsxImportSource preact */
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Send } from "../../src/board/islands/api.js";
import { Shopping, shoppingRow } from "../../src/board/islands/Shopping.js";
import type { ApiResult } from "../../src/board/shared.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function fakeSend() {
  const calls: { action: string; body: Record<string, string>; answer: (r: ApiResult) => void }[] = [];
  const send: Send = (action, body, _csrf, done) => {
    calls.push({ action, body, answer: (r) => act(() => done(r)) });
  };
  return { send, calls };
}

const titles = (c: Element) => Array.from(c.querySelectorAll("li .title")).map((t) => t.textContent);

describe("shopping island", () => {
  it("keeps the CSRF token in the form, so a plain submit (no script yet) isn't refused", () => {
    const { send } = fakeSend();
    const { container } = render(<Shopping csrf="tok" empty="Nothing." rows={[]} deleted={[]} send={send} />);
    const field = container.querySelector('form.addbar input[name="_csrf"]') as HTMLInputElement;
    expect(field.value).toBe("tok");
  });

  it("adds in title order, clearing the box and keeping it focused", () => {
    const { send, calls } = fakeSend();
    const { container } = render(
      <Shopping csrf="tok" empty="Nothing." rows={[shoppingRow("t1", "Apples"), shoppingRow("t2", "Milk")]} deleted={[]} send={send} />,
    );
    const box = screen.getByLabelText("Add to the list") as HTMLInputElement;
    box.focus();
    box.value = "  Bread  ";
    fireEvent.submit(box.form!);
    expect(box.value).toBe("");
    expect(document.activeElement).toBe(box);
    expect(titles(container)).toEqual(["Apples", "Bread", "Milk"]);
    expect(screen.getByText("Shopping · 3 to buy")).toBeTruthy();
    expect(calls[0]).toMatchObject({ action: "add", body: { title: "Bread" } });
    // Until the server answers, the new row's buttons are off.
    expect((screen.getByLabelText("Done: Bread") as HTMLButtonElement).disabled).toBe(true);
    calls[0]!.answer({ ok: true, outcome: "done", id: "t9" });
    expect((screen.getByLabelText("Done: Bread") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByLabelText("Done: Bread"));
    expect(calls[1]).toMatchObject({ action: "complete", body: { id: "t9" } });
  });

  it("takes the row away again, and gives the text back, if adding fails", () => {
    const { send, calls } = fakeSend();
    const { container } = render(<Shopping csrf="tok" empty="Nothing." rows={[]} deleted={[]} send={send} />);
    const box = screen.getByLabelText("Add to the list") as HTMLInputElement;
    box.value = "Bread";
    fireEvent.submit(box.form!);
    calls[0]!.answer({ ok: false, outcome: "failed" });
    expect(titles(container)).toEqual([]);
    expect(box.value).toBe("Bread");
    expect(screen.getByText(/Couldn't add Bread/)).toBeTruthy();
  });

  it("ignores an empty add", () => {
    const { send, calls } = fakeSend();
    render(<Shopping csrf="tok" empty="Nothing." rows={[]} deleted={[]} send={send} />);
    const box = screen.getByLabelText("Add to the list") as HTMLInputElement;
    box.value = "   ";
    fireEvent.submit(box.form!);
    expect(calls).toHaveLength(0);
  });

  it("× deletes at once with an Undo, which puts it back with its new ID", () => {
    const { send, calls } = fakeSend();
    render(<Shopping csrf="tok" empty="Nothing." rows={[shoppingRow("t1", "Milk")]} deleted={[]} send={send} />);
    fireEvent.click(screen.getByLabelText("Delete: Milk"));
    expect(screen.getByText("Deleted.")).toBeTruthy();
    expect(screen.getByText("Shopping · 0 to buy")).toBeTruthy();
    calls[0]!.answer({ ok: true, outcome: "done", undo: { action: "restore", id: "t1" } });
    fireEvent.click(screen.getByLabelText("Undo: Milk"));
    expect(calls[1]).toMatchObject({ action: "restore", body: { kind: "task", id: "t1" } });
    calls[1]!.answer({ ok: true, outcome: "done", id: "t5" });
    fireEvent.click(screen.getByLabelText("Delete: Milk"));
    expect(calls[2]).toMatchObject({ action: "delete", body: { id: "t5" } });
  });

  it("puts a deleted item back if the server refuses", () => {
    const { send, calls } = fakeSend();
    render(<Shopping csrf="tok" empty="Nothing." rows={[shoppingRow("t1", "Milk")]} deleted={[]} send={send} />);
    fireEvent.click(screen.getByLabelText("Delete: Milk"));
    calls[0]!.answer({ ok: false, outcome: "not-found" });
    expect(screen.getByLabelText("Delete: Milk")).toBeTruthy();
    expect(screen.getByText("That item isn't there any more.")).toBeTruthy();
  });

  it("offers Undo for 10 minutes, then the line goes", () => {
    vi.useFakeTimers();
    const { send, calls } = fakeSend();
    const { container } = render(<Shopping csrf="tok" empty="Nothing." rows={[shoppingRow("t1", "Milk")]} deleted={[]} send={send} />);
    fireEvent.click(screen.getByLabelText("Delete: Milk"));
    calls[0]!.answer({ ok: true, outcome: "done", undo: { action: "restore", id: "t1" } });
    act(() => {
      vi.advanceTimersByTime(9 * 60_000);
    });
    expect(screen.getByLabelText("Undo: Milk")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(61_000);
    });
    expect(titles(container)).toEqual([]);
  });

  it("shows items deleted lately (from the server) with their Undo, until their time is up", () => {
    vi.useFakeTimers();
    const { send } = fakeSend();
    const { container } = render(
      <Shopping csrf="tok" empty="Nothing." rows={[shoppingRow("t1", "Apples")]} deleted={[{ id: "t7", title: "Bread", msLeft: 30_000 }]} send={send} />,
    );
    expect(titles(container)).toEqual(["Apples", "Bread"]);
    expect(screen.getByLabelText("Undo: Bread")).toBeTruthy();
    expect(screen.getByText("Shopping · 1 to buy")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(31_000);
    });
    expect(titles(container)).toEqual(["Apples"]);
  });
});
