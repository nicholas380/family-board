// @vitest-environment jsdom
import { raw } from "hono/html";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOTION_CHECK_MS } from "../src/board/moments.js";
import { DEFAULT_SETTINGS } from "../src/board/settings.js";
import { SPEED_CHECK_ROUNDS, SPEED_CHECK_SCRIPT, SpeedCheck } from "../src/board/speedCheck.js";
import { Shell } from "../src/board/view.js";

/** The speed check (#202): SPEED_CHECK_SCRIPT over its section in jsdom, with made-up timings. */

const KEY = "fb-speed-check";
const BUNDLE = "http://localhost/board/static/islands.0123456789.js";

interface Timing {
  /** When this script ran ("fb-islands-before"), the bundle arrived, started and was ready, in ms. */
  before?: number;
  arrived?: number;
  start?: number;
  ready?: number;
  cached?: boolean;
  /** A cached script as the Elo reports it: a small transfer size, and a fetch that took no time. */
  cachedLikeElo?: boolean;
  noBundle?: boolean;
}

/** A performance object with the bundle's resource entry and the marks the page sets. */
function fakePerformance(t: Timing) {
  const marks = new Map<string, number>();
  const at: Record<string, number | undefined> = { "fb-islands-start": t.start ?? 120, "fb-islands-ready": t.ready ?? 150 };
  return {
    mark(name: string) {
      marks.set(name, name === "fb-islands-before" ? (t.before ?? 80) : at[name]!);
    },
    getEntriesByName(name: string) {
      const time = marks.get(name);
      return time === undefined ? [] : [{ name, startTime: time }];
    },
    getEntriesByType(type: string) {
      if (type !== "resource" || t.noBundle) return [];
      if (t.cachedLikeElo) return [{ name: BUNDLE, startTime: 60, responseEnd: 60.2, transferSize: 300, encodedBodySize: 19_000, decodedBodySize: 59_000 }];
      return [{ name: BUNDLE, startTime: 60, responseEnd: t.arrived ?? 90, transferSize: t.cached === false ? 60_000 : 0, encodedBodySize: 19_000, decodedBodySize: 59_000 }];
    },
  };
}

function run(t: Timing, url = "/board?check=speed") {
  window.history.replaceState(null, "", url);
  document.body.innerHTML = String(SpeedCheck({ bundleKb: 19.1, budgetKb: 20 }));
  const perf = fakePerformance(t);
  vi.stubGlobal("performance", perf);
  // Each run's own load listener: jsdom's window outlives a test, so dispatching "load" would wake earlier runs too.
  let onLoad: (() => void) | undefined;
  const listen = vi.spyOn(window, "addEventListener").mockImplementation((type: string, fn: unknown) => {
    if (type === "load") onLoad = fn as () => void;
  });
  new Function(SPEED_CHECK_SCRIPT)();
  listen.mockRestore();
  // The bundle runs after this script: its marks.
  perf.mark("fb-islands-start");
  perf.mark("fb-islands-ready");
  onLoad!();
  vi.advanceTimersByTime(0);
}

const text = (id: string) => document.getElementById(id)!.textContent;
const rows = () => [...document.querySelectorAll("#fb-speed-rows tr")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent));
const earlier = (load: number, mount: number) => ({ cached: true, kb: 58, fetch: 2, load, mount, ready: 400, longCount: null, longMs: 0 });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("PerformanceObserver", undefined);
  window.sessionStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("speed check (/board?check=speed)", () => {
  it("times the first load, keeps it, and goes on to the next", () => {
    run({ cached: false });
    expect(text("fb-speed-status")).toBe(`Measuring: load 1 of ${SPEED_CHECK_ROUNDS}...`);
    const kept = JSON.parse(window.sessionStorage.getItem(KEY)!);
    // Started 30 ms after it arrived (90 → 120), ready 30 ms later.
    expect(kept).toEqual([{ cached: false, kb: 58, fetch: 30, load: 30, mount: 30, ready: 150, longCount: null, longMs: 0 }]);
    expect(rows()).toEqual([]);
  });

  it("calls a script from the cache cached even when the browser reports a small transfer size, as the Elo does", () => {
    run({ cachedLikeElo: true });
    expect(JSON.parse(window.sessionStorage.getItem(KEY)!)[0]).toMatchObject({ cached: true });
    // A real download is still a download: more than the file's size crossed the wire, and it took a while.
    window.sessionStorage.clear();
    run({ cached: false });
    expect(JSON.parse(window.sessionStorage.getItem(KEY)!)[0]).toMatchObject({ cached: false });
  });

  it("counts from when the page reached the bundle, if it arrived earlier", () => {
    run({ before: 100, arrived: 90, start: 110 });
    expect(JSON.parse(window.sessionStorage.getItem(KEY)!)[0]).toMatchObject({ load: 10 });
  });

  it("after the last load shows every load, a verdict from the cached loads, and the hardware, then lets the board go back to normal", () => {
    const first = { ...earlier(400, 200), cached: false, fetch: 120 };
    window.sessionStorage.setItem(KEY, JSON.stringify([first, earlier(20, 10), earlier(24, 12), earlier(30, 14)]));
    const hold = vi.fn();
    (window as unknown as { fbMoments: { hold: (on: boolean) => void } }).fbMoments = { hold };
    run({ start: 112, ready: 125 }, `/board?check=speed&round=${SPEED_CHECK_ROUNDS}`);
    const r = rows();
    expect(r).toHaveLength(SPEED_CHECK_ROUNDS);
    expect(r[0]).toEqual(["1", "Downloaded 58 KB in 120 ms", "400 ms", "200 ms", "600 ms", "400 ms", "Not available"]);
    expect(r[4]).toEqual(["5", "From the cache", "22 ms", "13 ms", "35 ms", "125 ms", "Not available"]);
    // The median of the cached loads' start-up (30, 35, 36, 44): the download doesn't count.
    expect(text("fb-speed-verdict")).toBe(
      "Plenty of headroom: the board's script starts in about 36 ms. There's plenty of room within the budget. A script twice the size would add about 23 ms.",
    );
    expect(text("fb-speed-hardware")).toMatch(/^The browser says this screen has /);
    expect(text("fb-speed-status")).toMatch(/^Done\./);
    expect(window.location.pathname + window.location.search).toBe("/board");
    expect(window.sessionStorage.getItem(KEY)).toBeNull();
    expect(hold).toHaveBeenLastCalledWith(true);
    vi.advanceTimersByTime(MOTION_CHECK_MS.keep);
    expect(hold).toHaveBeenLastCalledWith(false);
    delete (window as unknown as { fbMoments?: unknown }).fbMoments;
  });

  it("says when the script is slow", () => {
    window.sessionStorage.setItem(KEY, JSON.stringify([earlier(250, 150), earlier(260, 150), earlier(240, 150), earlier(250, 160)]));
    run({ start: 340, ready: 490 }, `/board?check=speed&round=${SPEED_CHECK_ROUNDS}`);
    expect(text("fb-speed-verdict")).toMatch(/^Slow: the board's script takes about 400 ms to start\. Keep the budget, and think about splitting the script\./);
  });

  it("shows what it has if this browser can't keep results between loads", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("no storage");
    });
    run({});
    expect(rows()).toHaveLength(1);
    expect(text("fb-speed-status")).toMatch(/^Done\./);
    vi.restoreAllMocks();
  });

  it("says so when it can't find the bundle's timings", () => {
    run({ noBundle: true });
    expect(text("fb-speed-status")).toBe("Couldn't time the board's script on this screen.");
    expect(rows()).toEqual([]);
  });
});

describe("speed check on the board page", () => {
  const page = (islandsSrc?: string) =>
    String(
      Shell({
        title: "Family Board", tab: "home", nonce: "n", csrf: "c", screen: "Kitchen", night: false, nightColours: false,
        settings: DEFAULT_SETTINGS, time: "10:00", date: "2026-11-25", dayName: "Wednesday", attention: [], unavailable: [],
        islandsSrc, speedCheck: { bundleKb: 19.1, budgetKb: 20 }, children: raw("<p>Content</p>"),
      }),
    );

  it("runs its script, under the page's nonce, straight before the islands bundle it times", () => {
    const html = page("/board/static/islands.0123456789.js");
    expect(html).toContain('id="fb-speed"');
    expect(html).toContain("The script is 19.1 KB compressed; its budget is 20 KB.");
    expect(html).toMatch(/<script nonce="n">\s*\(function \(\) \{\s*var status = document\.getElementById\("fb-speed-status"\)[\s\S]*?<\/script><script src="\/board\/static\/islands\.0123456789\.js" nonce="n">/);
  });

  it("has no script to run without the islands", () => {
    expect(page()).not.toContain('getElementById("fb-speed-status")');
  });
});
