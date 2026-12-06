// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NAV_GIVE_UP_MS, NAV_SCRIPT } from "../src/board/nav.js";
import { OriginalCache } from "../src/board/originalCache.js";

/** NAV_SCRIPT over a plain page: a tap that leaves the page shows at once. */
describe("tap feedback on every page", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState(null, "", "/board/original?kind=task&id=t1");
    document.documentElement.className = "";
    document.body.innerHTML = `
      <a id="away" class="big btnlink" href="/board/original/attachment?n=1">Open</a>
      <a id="same" href="#top">Top</a>
      <a id="out" href="https://example.com/">Elsewhere</a>
      <a id="new" href="/board" target="_blank">New window</a>
      <a id="handled" href="/board/tasks">Tasks</a>
      <form id="f" action="/board/note" method="post"><button id="b">Save</button></form>`;
    new Function(NAV_SCRIPT)();
    // jsdom can't load pages: stop it trying, after the script has seen the event.
    window.addEventListener("click", (e) => e.preventDefault());
    window.addEventListener("submit", (e) => e.preventDefault());
  });
  const busy = () => document.documentElement.classList.contains("fb-going");
  const tap = (id: string) => document.getElementById(id)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

  it("presses the tapped button and starts the bar as soon as a link leaves the page", () => {
    tap("away");
    expect(busy()).toBe(true);
    expect(document.getElementById("away")!.className).toBe("big btnlink going");
    expect(document.getElementById("fb-going")!.getAttribute("aria-hidden")).toBe("true");
  });

  it("leaves a # on the same page, another site and a new window alone", () => {
    for (const id of ["same", "out", "new"]) {
      tap(id);
      expect(busy(), id).toBe(false);
    }
  });

  it("leaves a tap the page handles itself (the board's tabs, an island) alone", () => {
    document.getElementById("handled")!.addEventListener("click", (e) => e.preventDefault());
    tap("handled");
    expect(busy()).toBe(false);
  });

  it("shows a form being sent too", () => {
    const form = document.getElementById("f") as HTMLFormElement;
    form.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true, submitter: document.getElementById("b") }));
    expect(busy()).toBe(true);
    expect(document.getElementById("b")!.className).toBe("going");
  });

  it("stops looking busy when the page comes back from memory, or nothing has come for a long while", () => {
    tap("away");
    window.dispatchEvent(new Event("pageshow"));
    expect(busy()).toBe(false);
    expect(document.getElementById("away")!.className).toBe("big btnlink");
    tap("away");
    vi.advanceTimersByTime(NAV_GIVE_UP_MS);
    expect(busy()).toBe(false);
  });
});

describe("the original email's memory (OriginalCache, #198)", () => {
  it("makes a thing once, and again after it has expired", async () => {
    let now = 0;
    const cache = new OriginalCache(() => now, 1000, 100);
    let made = 0;
    const make = async () => ++made;
    expect(await cache.remember("a", make, () => 1)).toBe(1);
    expect(await cache.remember("a", make, () => 1)).toBe(1);
    now = 1000;
    expect(await cache.remember("a", make, () => 1)).toBe(2);
  });

  it("waits for something already on its way instead of making it twice", async () => {
    const cache = new OriginalCache(() => 0);
    let made = 0;
    let finish: (v: string) => void = () => {};
    const make = () => {
      made++;
      return new Promise<string>((r) => (finish = r));
    };
    const one = cache.remember("a", make, () => 1);
    const two = cache.remember("a", make, () => 1);
    expect(await cache.peek("a")).toBeUndefined();
    finish("page");
    expect(await Promise.all([one, two])).toEqual(["page", "page"]);
    expect(made).toBe(1);
    expect(await cache.peek("a")).toBe("page");
  });

  it("doesn't keep a failure, or an answer it's told not to", async () => {
    const cache = new OriginalCache(() => 0);
    await expect(cache.remember("a", async () => Promise.reject(new Error("down")), () => 1)).rejects.toThrow("down");
    await cache.remember("b", async () => "unavailable", () => 1, () => false);
    expect(cache.size).toEqual({ entries: 0, bytes: 0 });
  });

  it("lets the least recently used go once it holds too much", async () => {
    const cache = new OriginalCache(() => 0, 1000, 10);
    await cache.remember("a", async () => "a", () => 4);
    await cache.remember("b", async () => "b", () => 4);
    await cache.remember("a", async () => "x", () => 4);
    await cache.remember("c", async () => "c", () => 4);
    expect(await cache.peek("a")).toBe("a");
    expect(await cache.peek("b")).toBeUndefined();
    expect(cache.size).toEqual({ entries: 2, bytes: 8 });
  });
});
