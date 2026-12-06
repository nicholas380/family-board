// @vitest-environment jsdom
import { raw } from "hono/html";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem } from "../src/board/attention.js";
import { DEFAULT_SETTINGS } from "../src/board/settings.js";
import { ADD_TOGGLE_ID, DRAFT_ID, IDLE_MS, LATER_ID, REFRESH_LIMIT_MS } from "../src/board/shared.js";
import { BOARD_SCRIPT, Shell } from "../src/board/view.js";

/**
 * BOARD_SCRIPT running over a real board page in jsdom: the clock's hands
 * (#52), the room left for the fixed top block (#36), and the regular
 * refresh held while someone is using the board (#124). jsdom has no
 * layout, so the block's height is given.
 */

const STRIP: AttentionItem[] = [{ level: "red", text: "Overdue: Return the library book", href: "/board/tasks#task-t1", who: null }];

const ROWS = '<ul class="rows"><li id="task-t1" class="row">Return the library book</li></ul>';

function page(time: string, attention: AttentionItem[] = [], children = ROWS): string {
  return String(
    Shell({
      title: "Family Board",
      tab: "tasks",
      nonce: "n",
      csrf: "c",
      screen: "Kitchen",
      night: false,
      nightColours: true,
      settings: DEFAULT_SETTINGS,
      time,
      date: "2026-11-24",
      dayName: "Tuesday",
      attention,
      unavailable: [],
      children: raw(children),
    }),
  );
}

/**
 * Answers the script's GET of this tab with `next`, and the ping with
 * `pingStatus` (or never, if it's null). Every request is kept in `sent`.
 */
let next = "";
let pingStatus: number | null = null;
let sent: string[] = [];
class FakeXhr {
  readyState = 0;
  status = 0;
  responseText = "";
  responseURL = "";
  timeout = 0;
  url = "";
  onreadystatechange: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onerror: (() => void) | null = null;
  open(_method: string, url: string) {
    this.url = url;
  }
  setRequestHeader() {}
  send() {
    sent.push(this.url);
    const ping = this.url.indexOf("/board/ping") === 0;
    if (ping && pingStatus === null) return;
    this.readyState = 4;
    this.status = ping ? pingStatus! : 200;
    this.responseText = ping ? "ok" : next;
    this.onreadystatechange?.();
  }
}

/** Heights jsdom can't work out: the top block's, by whether the strip is showing. */
function giveHeights() {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.id !== "fb-top") return 0;
      return this.querySelector(".strip") ? 452 : 348;
    },
  });
}

const hand = (id: string) => document.getElementById(id)!.getAttribute("transform");
const label = () => document.getElementById("fb-clock")!.getAttribute("aria-label");
const advance = (ms: number) => vi.advanceTimersByTime(ms);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-11-24T07:39:05Z") });
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
  pingStatus = null;
  sent = [];
  window.sessionStorage.clear();
  giveHeights();
  document.documentElement.style.scrollPaddingTop = "";
  document.body.innerHTML = page("07:39", STRIP);
  new Function(BOARD_SCRIPT)();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight;
  delete window.fbBoard;
  delete window.fbIslands;
  delete (window as unknown as Record<string, unknown>).fbMoments;
});

describe("the clock's hands", () => {
  it("start where the server drew them", () => {
    expect(hand("fb-hour")).toBe("rotate(229.5 100 100)");
    expect(hand("fb-minute")).toBe("rotate(234 100 100)");
    expect(label()).toBe("Time 07:39");
  });

  it("move on from data-now-min with the time since the page loaded", () => {
    advance(60_000);
    expect(hand("fb-minute")).toBe("rotate(240 100 100)");
    expect(hand("fb-hour")).toBe("rotate(230 100 100)");
    expect(label()).toBe("Time 07:40");
    advance(20 * 60_000);
    expect(hand("fb-minute")).toBe("rotate(0 100 100)");
    expect(hand("fb-hour")).toBe("rotate(240 100 100)");
    expect(label()).toBe("Time 08:00");
  });

  it("go round past midnight and noon", () => {
    advance((16 * 60 + 20) * 60_000);
    expect(label()).toBe("Time 23:59");
    expect(hand("fb-hour")).toBe("rotate(359.5 100 100)");
    advance(60_000);
    expect(label()).toBe("Time 00:00");
    expect(hand("fb-hour")).toBe("rotate(0 100 100)");
  });

  it("keep working after the page is swapped in place", () => {
    advance(30_000);
    next = page("09:05");
    window.fbBoard!.refresh();
    expect(label()).toBe("Time 09:05");
    advance(60_000);
    expect(hand("fb-minute")).toBe("rotate(36 100 100)");
    expect(hand("fb-hour")).toBe("rotate(273 100 100)");
    expect(label()).toBe("Time 09:06");
  });
});

describe("room for the fixed top block", () => {
  it("leaves the block's height (plus a little) above a linked row", () => {
    expect(document.documentElement.style.scrollPaddingTop).toBe("468px");
  });

  it("measures again after a swap, when the strip has gone", () => {
    next = page("09:05");
    window.fbBoard!.refresh();
    expect(document.documentElement.style.scrollPaddingTop).toBe("364px");
  });

  it("puts a linked row back in view below the block once the page has loaded", () => {
    const row = document.getElementById("task-t1")!;
    const scrolled = vi.fn();
    row.scrollIntoView = scrolled;
    window.history.replaceState(null, "", "/board/tasks#task-t1");
    window.dispatchEvent(new Event("load"));
    // (Earlier tests' copies of the script listen too, in this shared window.)
    expect(scrolled).toHaveBeenCalled();
    expect(document.documentElement.style.scrollPaddingTop).toBe("468px");
  });
});

describe("the regular refresh (#124)", () => {
  const MIN = 60_000;
  let load: ReturnType<typeof vi.fn<(url: string) => void>>;
  const tabGets = () => sent.filter((u) => u.indexOf("/board/ping") !== 0);
  const touch = () => document.body.dispatchEvent(new Event("touchstart", { bubbles: true }));

  /** A fresh page at `address`, with `children` in it, and BOARD_SCRIPT running over it with good pings. */
  function start(children = ROWS, address = "/board/tasks") {
    vi.clearAllTimers();
    window.history.replaceState(null, "", address);
    document.body.innerHTML = page("07:39", [], children);
    new Function(BOARD_SCRIPT)();
    load = vi.fn<(url: string) => void>();
    window.fbBoard!.load = load;
    pingStatus = 200;
    next = page("07:50", [], children.replace(/<div class="notebox[^"]*">.*?<\/div>/, ""));
  }

  it("goes after a good ping when nobody is using the board", () => {
    start();
    advance(MIN);
    expect(load).toHaveBeenCalledWith("/board/tasks");
  });

  it("waits IDLE_MS after a touch, scroll or key press, then goes as soon as that's up", () => {
    for (const input of ["touchstart", "mousedown", "keydown", "wheel", "scroll"]) {
      start();
      advance(30_000);
      document.dispatchEvent(new Event(input));
      advance(IDLE_MS - 2000);
      expect(load, input).not.toHaveBeenCalled();
      advance(3000);
      expect(load, input).toHaveBeenCalledTimes(1);
    }
  });

  it("counts input on the page before this one (tapping a tab)", () => {
    start();
    touch();
    start();
    advance(2 * MIN);
    expect(load).not.toHaveBeenCalled();
    advance(IDLE_MS);
    expect(load).toHaveBeenCalled();
  });

  it("keeps pinging while it's held", () => {
    start();
    touch();
    advance(5 * MIN);
    expect(sent.filter((u) => u.indexOf("/board/ping") === 0).length).toBe(5);
  });

  const holds: [string, string, () => void][] = [
    ["a text box with focus", '<input type="text" id="other">', () => document.getElementById("other")!.focus()],
    ["words in the add box", `<input type="text" id="${DRAFT_ID}">`, () => ((document.getElementById(DRAFT_ID) as HTMLInputElement).value = "loo roll")],
    ["a note box open", '<div class="notebox"><textarea></textarea></div>', () => {}],
    ["a Change preview open", '<div class="notebox changebox"><button>Apply</button></div>', () => {}],
    ["an “I'll do it” picker open", '<div class="picker"></div>', () => {}],
    ["the add box's “Loo roll → Shopping” line", "", () => (window.fbIslands = { mount: () => 0, unmount: () => {}, busy: () => true, pending: () => 0 })],
    ["a header moment playing", "", () => ((window as unknown as { fbMoments: unknown }).fbMoments = { busy: () => true })],
    ["the mic recording", '<p class="micbox">Recording 0:05</p>', () => {}],
    ["the mic showing “Heard:”", '<div class="micbox heard"><textarea id="fb-heard"></textarea></div>', () => {}],
    ["an action on its way", "", () => (window.fbIslands = { mount: () => 0, unmount: () => {}, busy: () => true, pending: () => 1 })],
    ["words in a note box", '<div class="notebox"><textarea id="note"></textarea></div>', () => ((document.getElementById("note") as HTMLTextAreaElement).value = "Bring a bag")],
  ];

  it.each(holds)("is held by %s", (_name, html, setUp) => {
    start(ROWS + html);
    touch();
    setUp();
    advance(IDLE_MS + 2 * MIN);
    expect(load).not.toHaveBeenCalled();
  });

  it("goes as soon as a hold ends", () => {
    start(ROWS + '<div class="picker"></div>');
    touch();
    advance(IDLE_MS + MIN);
    expect(load).not.toHaveBeenCalled();
    document.querySelector(".picker")!.remove();
    advance(1000);
    expect(load).toHaveBeenCalledWith("/board/tasks");
  });

  it("brings a shown-in-full Inbox back to its first rows, keeping the rest of the address", () => {
    start(ROWS, "/board?inbox=all&msg=kept&unconfirm=t1&kind=task");
    advance(MIN);
    expect(load).toHaveBeenCalledWith("/board?msg=kept&unconfirm=t1&kind=task");
  });

  describe("after REFRESH_LIMIT_MS with no input", () => {
    const soft = holds.slice(0, 7);
    it.each(soft)("goes anyway, in place, through %s", (_name, html, setUp) => {
      start(ROWS + html);
      touch();
      setUp();
      advance(REFRESH_LIMIT_MS - MIN);
      expect(tabGets()).toEqual([]);
      advance(MIN + 1000);
      expect(load).not.toHaveBeenCalled();
      expect(tabGets()).toEqual(["/board/tasks"]);
      expect(document.getElementById("fb-updated")!.textContent).toBe("Updated 07:50");
      expect(document.querySelector(".notebox")).toBeNull();
    });

    it("keeps words in the add box", () => {
      start(ROWS + `<input type="text" id="${DRAFT_ID}">`);
      touch();
      (document.getElementById(DRAFT_ID) as HTMLInputElement).value = "loo roll";
      advance(REFRESH_LIMIT_MS + MIN);
      expect(new Set(tabGets())).toEqual(new Set(["/board/tasks"]));
      expect((document.getElementById(DRAFT_ID) as HTMLInputElement).value).toBe("loo roll");
    });

    const ADD = `<details id="${ADD_TOGGLE_ID}"><summary>+ Add</summary><input type="text" id="${DRAFT_ID}"></details>`;
    const toggle = () => document.getElementById(ADD_TOGGLE_ID) as HTMLDetailsElement;

    it("keeps “+ Add” open, with or without words in it (#152)", () => {
      start(ROWS + ADD);
      touch();
      toggle().open = true;
      advance(REFRESH_LIMIT_MS + MIN);
      expect(new Set(tabGets())).toEqual(new Set(["/board/tasks"]));
      expect(toggle().open).toBe(true);

      start(ROWS + ADD);
      touch();
      (document.getElementById(DRAFT_ID) as HTMLInputElement).value = "loo roll";
      advance(REFRESH_LIMIT_MS + MIN);
      expect(toggle().open).toBe(true);
      expect((document.getElementById(DRAFT_ID) as HTMLInputElement).value).toBe("loo roll");
    });

    it("doesn't hold a refresh for “+ Add” closed and empty", () => {
      start(ROWS + ADD);
      touch();
      advance(IDLE_MS + MIN);
      expect(load).toHaveBeenCalledWith("/board/tasks");
    });

    it("puts the cursor in the box when “+ Add” opens", () => {
      start(ROWS + ADD);
      toggle().open = true;
      toggle().dispatchEvent(new Event("toggle"));
      expect(document.activeElement!.id).toBe(DRAFT_ID);
    });

    const later = () => document.getElementById(LATER_ID) as HTMLDetailsElement;

    it("keeps “Later this week” as the person left it through an in-place refresh", () => {
      // Words in the add box hold the refresh until REFRESH_LIMIT_MS, then it goes in place.
      const words = () => ((document.getElementById(DRAFT_ID) as HTMLInputElement).value = "loo roll");
      start(ROWS + `<input type="text" id="${DRAFT_ID}"><details id="${LATER_ID}"><summary>Later this week</summary></details>`);
      touch();
      words();
      later().open = true;
      advance(REFRESH_LIMIT_MS + MIN);
      expect(new Set(tabGets())).toEqual(new Set(["/board/tasks"]));
      expect(later().open).toBe(true);

      // Starts open (nothing today or tomorrow), closed by a tap: stays closed.
      start(ROWS + `<input type="text" id="${DRAFT_ID}"><details id="${LATER_ID}" open><summary>Later this week</summary></details>`);
      touch();
      words();
      later().open = false;
      advance(REFRESH_LIMIT_MS + MIN);
      expect(new Set(tabGets())).toEqual(new Set(["/board/tasks"]));
      expect(later().open).toBe(false);
    });

    it("doesn't hold the idle reload for “Later this week” open, so the wall screen folds it again", () => {
      start(ROWS + `<details id="${LATER_ID}" open><summary>Later this week</summary></details>`);
      touch();
      advance(IDLE_MS + MIN);
      expect(load).toHaveBeenCalledWith("/board/tasks");
    });

    it("folds a shown-in-full Inbox, in the address too", () => {
      start(ROWS + '<div class="picker"></div>', "/board?inbox=all");
      touch();
      advance(REFRESH_LIMIT_MS + MIN);
      expect(new Set(tabGets())).toEqual(new Set(["/board"]));
      expect(window.location.pathname + window.location.search).toBe("/board");
    });

    const hard = holds.slice(7);
    it.each(hard)("still waits for %s", (_name, html, setUp) => {
      start(ROWS + html);
      touch();
      setUp();
      advance(REFRESH_LIMIT_MS + 10 * MIN);
      expect(load).not.toHaveBeenCalled();
      expect(tabGets()).toEqual([]);
    });

    it("still waits for a button's request on its way", () => {
      start(ROWS + '<form method="post" action="/board/actions/complete"><input type="hidden" name="id" value="t1"><button>Done</button></form>');
      // The button's POST never comes back.
      const send = FakeXhr.prototype.send;
      FakeXhr.prototype.send = function (this: FakeXhr) {
        if (this.url.indexOf("/board/actions/") === 0) return void sent.push(this.url);
        return send.call(this);
      };
      try {
        touch();
        document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        advance(REFRESH_LIMIT_MS + 5 * MIN);
        expect(load).not.toHaveBeenCalled();
        // (Earlier tests' copies of the script send it too, in this shared document.)
        expect(new Set(tabGets())).toEqual(new Set(["/board/actions/complete"]));
      } finally {
        FakeXhr.prototype.send = send;
      }
    });
  });

  it("leaves a form inside a mounted island to the island, so nothing is added twice", () => {
    start(ROWS + '<div data-island="shopping" data-island-mounted="1"><form method="post" action="/board/shopping/add"><input name="title" value="Olive oil"></form></div>');
    const before = tabGets().length;
    const event = new Event("submit", { bubbles: true, cancelable: true });
    document.querySelector("[data-island-mounted] form")!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(sent.filter((u) => u === "/board/shopping/add")).toEqual([]);
    expect(tabGets().length).toBe(before);
  });

  describe("a refresh in place after an action (Keep, Apply)", () => {
    it("keeps Show all, the scroll position and the Undo in the address", () => {
      start(ROWS, "/board?inbox=all&msg=kept&unconfirm=t1&kind=task");
      Object.defineProperty(window, "pageYOffset", { configurable: true, value: 640 });
      const scrollTo = vi.fn();
      vi.stubGlobal("scrollTo", scrollTo);
      try {
        window.fbBoard!.refresh();
        expect(tabGets()).toEqual(["/board?inbox=all&msg=kept&unconfirm=t1&kind=task"]);
        expect(scrollTo).toHaveBeenLastCalledWith(0, 640);
        // The script's own scrolling isn't someone using the board.
        window.dispatchEvent(new Event("scroll"));
        document.dispatchEvent(new Event("scroll"));
        advance(MIN);
        expect(load).toHaveBeenCalled();
      } finally {
        delete (window as unknown as Record<string, unknown>).pageYOffset;
      }
    });
  });

  describe("the footer", () => {
    const footer = () => document.getElementById("fb-updated")!;

    it("stays as it is while held with good pings", () => {
      start(ROWS + '<p class="micbox">Recording</p>');
      advance(30 * MIN);
      expect(load).not.toHaveBeenCalled();
      expect(footer().className).toBe("updated");
      expect(footer().textContent).toBe("Updated 07:39");
    });

    it("warns when pings fail, and stops warning when they work again", () => {
      start();
      pingStatus = 503;
      advance(9 * MIN);
      expect(footer().className).toBe("updated");
      advance(2 * MIN);
      expect(footer().className).toBe("updated stale");
      expect(footer().textContent).toBe("Not updated since 07:39");
      touch();
      pingStatus = 200;
      advance(MIN);
      expect(footer().className).toBe("updated");
      expect(footer().textContent).toBe("Updated 07:39");
    });
  });
});

describe("tabs and calendar days in place (#208)", () => {
  let visit: ReturnType<typeof vi.fn<(url: string) => void>>;
  let scrolledTo: { id: string; how: unknown }[];

  function start(address = "/board/tasks") {
    vi.clearAllTimers();
    window.history.replaceState(null, "", address);
    document.body.innerHTML = page("07:39", [], ROWS + '<a id="item" href="/board/item?kind=task&id=t1">Open</a><a id="up" href="#h-grid">Back to the four weeks</a><h2 id="h-grid">Grid</h2>');
    new Function(BOARD_SCRIPT)();
    visit = vi.fn<(url: string) => void>();
    window.fbBoard!.visit = visit;
    scrolledTo = [];
    Element.prototype.scrollIntoView = function (this: Element, how?: unknown) {
      scrolledTo.push({ id: this.id, how });
    } as typeof Element.prototype.scrollIntoView;
    next = page("07:50", [], '<section id="list"><h2>From Thu 26</h2></section>');
  }
  function tap(selector: string): boolean {
    const e = new MouseEvent("click", { bubbles: true, cancelable: true });
    document.querySelector(selector)!.dispatchEvent(e);
    return e.defaultPrevented;
  }
  const tab = (label: string) => `#fb .tab[href="${label}"]`;

  it("puts another tab in place, without loading the page, and adds it to the history", () => {
    start();
    const length = window.history.length;
    expect(tap(tab("/board/calendar"))).toBe(true);
    expect(sent).toContain("/board/calendar");
    expect(document.getElementById("list")).not.toBeNull();
    expect(window.location.pathname).toBe("/board/calendar");
    expect(window.history.length).toBe(length + 1);
    expect(visit).not.toHaveBeenCalled();
  });

  it("brings a day's list into view gently, on the same tab (a day on the calendar)", () => {
    start("/board/calendar");
    document.getElementById("fb")!.insertAdjacentHTML("beforeend", '<a id="day" class="cell" href="/board/calendar?day=2026-11-26#list">26</a>');
    expect(tap("#day")).toBe(true);
    expect(sent).toContain("/board/calendar?day=2026-11-26");
    expect(window.location.pathname + window.location.search + window.location.hash).toBe("/board/calendar?day=2026-11-26#list");
    expect(scrolledTo).toEqual([{ id: "list", how: { behavior: "smooth", block: "start" } }]);
  });

  it("goes back up to the four weeks gently, without asking the service (#208)", () => {
    start("/board/calendar");
    expect(tap("#up")).toBe(true);
    expect(scrolledTo).toEqual([{ id: "h-grid", how: { behavior: "smooth", block: "start" } }]);
    expect(sent.filter((u) => u.indexOf("/board/ping") !== 0)).toEqual([]);
  });

  it("loads the page the ordinary way when what comes back isn't a board (signed out, say)", () => {
    start();
    next = "<html><body><h1>Pair this screen</h1></body></html>";
    tap(tab("/board/shopping"));
    expect(visit).toHaveBeenCalledWith("http://localhost:3000/board/shopping");
  });

  it("leaves a link to anything but a tab to the browser", () => {
    start();
    expect(tap("#item")).toBe(false);
    expect(sent.filter((u) => u.indexOf("/board/ping") !== 0)).toEqual([]);
  });

  it("puts the page from the history back in place on Back", () => {
    start();
    tap(tab("/board/calendar"));
    sent = [];
    window.history.replaceState(null, "", "/board/tasks");
    window.dispatchEvent(new PopStateEvent("popstate"));
    // Every test here runs the script again over the same window, so each copy answers: all ask for the same page.
    expect(new Set(sent)).toEqual(new Set(["/board/tasks"]));
  });
});
