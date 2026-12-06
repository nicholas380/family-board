// @vitest-environment jsdom
import { raw } from "hono/html";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AttentionItem } from "../src/board/attention.js";
import {
  DAY_MOMENTS,
  MOMENT_GAP_MS,
  MOMENT_MS,
  MOMENTS_CSS,
  MOMENTS_SCRIPT,
  MOTION_CHECK_MS,
  MOTION_CHECK_PLAN,
  MOTION_CHECK_SCRIPT,
  NIGHT_MOMENTS,
  RABBIT_VISIT,
  sycamoreLeafPath,
} from "../src/board/moments.js";
import { type BoardSettings, DEFAULT_SETTINGS } from "../src/board/settings.js";
import { HORSE_SETTINGS } from "./houseFixture.js";
import { BOARD_SCRIPT, Shell } from "../src/board/view.js";

/** The header's moments (#40): MOMENTS_SCRIPT over a real board page in jsdom, with a seeded random. */

const RED: AttentionItem[] = [{ level: "red", text: "Overdue: Return the library book", href: "/board/tasks#task-t1", who: null }];

/** Pages use a house with a horse and every spot (houseFixture.ts), unless a test gives other settings. */
function page(opts: { night?: boolean; date?: string; attention?: AttentionItem[]; motionCheck?: boolean; birthday?: boolean; settings?: BoardSettings } = {}): string {
  const base = opts.settings ?? HORSE_SETTINGS;
  return String(
    Shell({
      title: "Family Board",
      tab: "home",
      nonce: "n",
      csrf: "c",
      screen: "Kitchen",
      night: opts.night ?? false,      nightColours: true,
      // A made-up birthday on the page's date, when asked for.
      settings: opts.birthday
        ? { ...base, birthdays: [{ name: "sam", month: Number((opts.date ?? "2026-11-25").slice(5, 7)), day: Number((opts.date ?? "2026-11-25").slice(8, 10)) }] }
        : base,
      time: "10:00",
      date: opts.date ?? "2026-11-25",
      dayName: "Wednesday",
      attention: opts.attention ?? [],
      unavailable: [],
      motionCheck: opts.motionCheck,
      children: raw("<p>Content</p>"),
    }),
  );
}

type Moments = { play: (kind: string, variant?: string) => number; busy: () => boolean; hold: (on: boolean) => void };
const moments = () => (window as unknown as { fbMoments: Moments }).fbMoments;
const house = () => document.getElementById("fb-house")!;

/** A small seeded random (mulberry32), so a run is the same every time. */
function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The last loaded script's timers, so a reload can stop them (vi.clearAllTimers would also reset the clock). */
let timers: { intervals: ReturnType<typeof setInterval>[]; timeouts: ReturnType<typeof setTimeout>[] } = { intervals: [], timeouts: [] };

const rendered = new Map<string, string>();

/** Loads the page and its moments script, as the screen does on each reload. */
function load(opts: Parameters<typeof page>[0] = {}) {
  timers.intervals.forEach(clearInterval);
  timers.timeouts.forEach(clearTimeout);
  const mine: typeof timers = { intervals: [], timeouts: [] };
  timers = mine;
  const key = JSON.stringify(opts);
  document.body.innerHTML = rendered.get(key) ?? rendered.set(key, page(opts)).get(key)!;
  new Function("setInterval", "setTimeout", MOMENTS_SCRIPT)(
    (fn: () => void, ms: number) => {
      const id = setInterval(fn, ms);
      mine.intervals.push(id);
      return id;
    },
    (fn: () => void, ms: number) => {
      const id = setTimeout(fn, ms);
      mine.timeouts.push(id);
      return id;
    },
  );
}

interface Played {
  kind: string;
  classes: string;
  start: number;
  end: number;
}

/**
 * Runs the board for `hours`, a second at a time, reloading the page every
 * minute as BOARD_SCRIPT does (but not while a moment plays, as its check
 * waits), and records every moment.
 */
function run(hours: number, opts: Parameters<typeof page>[0] = {}): Played[] {
  load(opts);
  const played: Played[] = [];
  let current: Played | null = null;
  let sinceLoad = 0;
  for (let t = 0; t < hours * 3600; t++) {
    vi.advanceTimersByTime(1000);
    sinceLoad++;
    const kind = house().getAttribute("data-moment");
    if (kind && !current) {
      current = { kind, classes: house().className, start: Date.now(), end: 0 };
      played.push(current);
    } else if (!kind && current) {
      current.end = Date.now();
      current = null;
    } else if (kind && current && kind !== current.kind) {
      throw new Error(`${kind} started while ${current.kind} was playing`);
    }
    if (sinceLoad >= 60 && !moments().busy()) {
      load(opts);
      sinceLoad = 0;
    }
  }
  return played.filter((p) => p.end > 0);
}

/**
 * One long daytime run, shared by the tests that only read it (made on first
 * use, under that test's fake timers). It takes a few seconds, and more on
 * CI, so the scheduler's tests have a longer timeout (SCHEDULER_TIMEOUT_MS).
 */
let day: Played[] | null = null;
const dayRun = () => (day ??= run(10));

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-11-25T10:00:00Z") });
  vi.spyOn(Math, "random").mockImplementation(seeded(40));
  window.localStorage.clear();
  // jsdom says the page is hidden; the screen shows it.
  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as unknown as { fbMoments?: Moments }).fbMoments;
});

/** Whichever scheduler test makes the day's run pays for it: ~3.5 s locally, ~6.5 s on CI. */
const SCHEDULER_TIMEOUT_MS = 30_000;

describe("header moments: the scheduler", { timeout: SCHEDULER_TIMEOUT_MS }, () => {
  it("plays one at a time, rarely: 1½ to 4 minutes still between them, across the minute's reloads", () => {
    expect(MOMENT_GAP_MS).toEqual({ min: 90_000, max: 240_000 });
    const played = dayRun();
    expect(played.length).toBeGreaterThan((10 * 60) / 4.5);
    expect(played.length).toBeLessThan((10 * 60) / 1.5);
    for (let i = 1; i < played.length; i++) {
      expect(played[i]!.start - played[i - 1]!.end, `before moment ${i}`).toBeGreaterThanOrEqual(MOMENT_GAP_MS.min - 1000);
      expect(played[i]!.start - played[i - 1]!.end, `before moment ${i}`).toBeLessThanOrEqual(MOMENT_GAP_MS.max + 61000);
    }
  });

  it("plays every daytime moment, never the same one twice running", () => {
    const played = dayRun();
    expect(new Set(played.map((p) => p.kind))).toEqual(new Set(DAY_MOMENTS));
    for (let i = 1; i < played.length; i++) expect(played[i]!.kind).not.toBe(played[i - 1]!.kind);
  });

  it("never sends the leaf the same way twice running, and sometimes sends a seed instead", () => {
    const leaves = dayRun().filter((p) => p.kind === "leaf");
    const dirs = leaves.map((p) => (/\bm-rtl\b/.test(p.classes) ? "rtl" : "ltr"));
    expect(leaves.length).toBeGreaterThan(10);
    for (let i = 1; i < dirs.length; i++) expect(dirs[i], `leaf ${i}`).not.toBe(dirs[i - 1]);
    const seeds = leaves.filter((p) => /\bm-seed\b/.test(p.classes)).length;
    expect(seeds).toBeGreaterThan(0);
    expect(seeds).toBeLessThan(leaves.length / 2);
  });

  it("won't start a second moment while one is playing", () => {
    load();
    const robin = moments().play("robin");
    expect(robin).toBe(MOMENT_MS.robin);
    expect(moments().play("leaf")).toBe(0);
    expect(moments().play("horse")).toBe(0);
    expect(house().getAttribute("data-moment")).toBe("robin");
    vi.advanceTimersByTime(robin + 300);
    expect(house().getAttribute("data-moment")).toBeNull();
    expect(house().className).toBe("house");
    expect(moments().play("leaf")).toBeGreaterThan(0);
  });

  it("nods the horse's head, swishes its tail once or twice, or both", () => {
    load();
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const ms = moments().play("horse");
      seen.add(house().className.replace("house ", ""));
      vi.advanceTimersByTime(ms + 300);
    }
    expect(seen).toEqual(new Set(["m-head", "m-tail", "m-tail2", "m-head m-tail", "m-head m-tail2"]));
  });

  it("at night plays only the owl, the horse and the smoke", () => {
    const played = run(3, { night: true });
    expect(new Set(played.map((p) => p.kind))).toEqual(new Set(["owl", "horse", "smoke"]));
    expect(document.querySelector(".owl")).not.toBeNull();
    expect(moments().play("leaf")).toBe(0);
  });

  it("has no owl by day", () => {
    load();
    expect(document.querySelector(".owl")).toBeNull();
    expect(moments().play("owl")).toBe(0);
  });

  it("makes the smoke heavier in December", () => {
    load({ date: "2026-12-05" });
    expect(moments().play("smoke")).toBe(MOMENT_MS.wisp + 2 * MOMENT_MS.smokeGap);
    expect(house().className).toBe("house m-smoke m-smoke3");
    vi.advanceTimersByTime(20000);
    load({ date: "2026-11-25" });
    moments().play("smoke");
    expect(house().className).toMatch(/^house m-smoke( m-smoke2)?$/);
  });

  it("snows only in the season, and puts up balloons only on a birthday, and both join the daytime moments then", () => {
    load();
    expect(moments().play("snow")).toBe(0);
    expect(moments().play("balloons")).toBe(0);
    const played = run(6, { date: "2026-12-18", birthday: true });
    const kinds = new Set(played.map((p) => p.kind));
    expect(kinds).toEqual(new Set([...DAY_MOMENTS, "snow", "balloons"]));
    expect(played.find((p) => p.kind === "snow")!.end - played.find((p) => p.kind === "snow")!.start).toBeGreaterThanOrEqual(MOMENT_MS.snow);
  });

  it("snows at night in the season too, but doesn't sway the balloons", () => {
    const played = run(3, { date: "2026-12-18", birthday: true, night: true });
    expect(new Set(played.map((p) => p.kind))).toEqual(new Set([...NIGHT_MOMENTS, "snow"]));
    expect(moments().play("balloons")).toBe(0);
  });

  it("doesn't snow at night out of the season", () => {
    load({ date: "2026-11-25", night: true });
    expect(moments().play("snow")).toBe(0);
  });

  it("keeps still while the attention strip has something red", () => {
    expect(run(1, { attention: RED })).toEqual([]);
  });

  it("keeps still with reduced motion, even when asked", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(prefers-reduced-motion: reduce)" }));
    expect(run(1)).toEqual([]);
    expect(moments().play("robin")).toBe(0);
  });

  it("without storage, still plays them now and then, one at a time", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage off");
    });
    const played = run(3);
    expect(played.length).toBeGreaterThan((3 * 60) / 8);
    expect(played.length).toBeLessThan((3 * 60) / 1.5);
  });

  it("tells the minute's reload to wait while a moment plays", () => {
    expect(BOARD_SCRIPT).toContain("window.fbMoments && window.fbMoments.busy()");
  });
});

describe("header moments: the still header", () => {
  it("renders with nothing playing: no moment class, and every moving part hidden or still", () => {
    document.body.innerHTML = page();
    expect(house().className).toBe("house");
    expect(house().hasAttribute("data-moment")).toBe(false);
    for (const sel of [".leaf-drift", ".seed-drift", ".rabbit-run", ".robin-fly", ".wisp"]) {
      expect(document.querySelector(sel)!.classList.contains("mo"), sel).toBe(true);
    }
    expect(MOMENTS_CSS).toContain(".house .mo { position: absolute; left: 0; top: 0; opacity: 0; }");
  });

  it("animates only under a moment class, which only the script adds", () => {
    const css = MOMENTS_CSS.replace(/\/\*[\s\S]*?\*\//g, "");
    // Every rule that sets an animation (other than the reduced-motion "none").
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*\banimation(?:-delay)?:[^{}]*)\}/g)]
      .filter((m) => !/animation: none/.test(m[2]!))
      .map((m) => m[1]!.trim());
    expect(rules.length).toBeGreaterThan(10);
    for (const selector of rules) {
      for (const part of selector.split(",")) expect(part.trim(), selector).toMatch(/^\.house\.m-[a-z0-9]+ /);
    }
  });

  it("stops everything with reduced motion", () => {
    expect(MOMENTS_CSS).toContain("@media (prefers-reduced-motion: reduce) { .house, .house * { animation: none !important; } }");
  });

  it("animates only transform and opacity", () => {
    const keyframes = [...MOMENTS_CSS.matchAll(/@keyframes [\w-]+ \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)];
    expect(keyframes.length).toBeGreaterThan(10);
    for (const [, body] of keyframes) {
      for (const [, decls] of body!.matchAll(/\{([^{}]*)\}/g)) {
        for (const decl of decls!.split(";").map((d) => d.trim()).filter(Boolean)) {
          expect(decl.split(":")[0]!.trim()).toMatch(/^(transform|opacity)$/);
        }
      }
    }
    expect(MOMENTS_CSS).not.toMatch(/filter|blur|gradient/i);
  });

  it("hops the rabbit in, stops it to look out, and hops it back the way it came (#163)", () => {
    const v = RABBIT_VISIT;
    const frames = (name: string) => new RegExp(`@keyframes ${name} \\{([^\\n]*)\\}`).exec(MOMENTS_CSS)![1]!;
    // Starts and ends off the frame, at the same edge; stops part way along.
    const run = frames("fb-rabbit-run");
    expect(run).toMatch(new RegExp(`^ 0% \\{ opacity: 1; transform: translateX\\(${v.from}px\\); \\}`));
    expect(run).toMatch(new RegExp(`100% \\{ opacity: 1; transform: translateX\\(${v.from}px\\); \\} $`));
    expect(run).toContain(`translateX(${v.from + v.hops * v.hopPx}px)`);
    // The body, ears and both legs move as it hops, not just its position.
    for (const part of ["rabbit", "rb-hind", "rb-fore", "rb-ears"]) expect(MOMENTS_CSS).toMatch(new RegExp(`\\.house\\.m-rabbit \\.${part} \\{ animation: fb-rabbit-`));
    // Faces the viewer while stopped, and is turned round (out of sight) before it leaves.
    expect(frames("fb-rabbit-face")).toMatch(/\{ opacity: 1; \}/);
    expect(MOMENTS_CSS).toContain(".house .rb-face { opacity: 0; }");
    expect(frames("fb-rabbit-turn")).toMatch(/scaleX\(-1\)/);
    expect(v.face[1]).toBeLessThan(v.back[0]);
    expect(v.out + v.hops * v.hopMs).toBeLessThanOrEqual(MOMENT_MS.rabbit);
  });

  it("draws the sycamore leaf with five pointed lobes and a toothed edge", () => {
    const d = sycamoreLeafPath();
    const outline = /^M([^Z]+)Z/.exec(d)![1]!.split("L");
    expect(outline.length).toBe(1 + 5 * 8);
    expect((d.match(/M16 17L/g) ?? []).length).toBe(5);
  });

});

describe("header moments: the motion check (/board?check=moments)", () => {
  beforeEach(() => {
    // jsdom draws no frames: one every 16 ms, stamped with the (fake) clock.
    vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 16));
    vi.stubGlobal("PerformanceObserver", undefined);
  });

  const check = (opts: Parameters<typeof page>[0] = {}) => {
    load({ ...opts, motionCheck: true });
    new Function(MOTION_CHECK_SCRIPT)();
  };
  const rows = () => [...document.querySelectorAll("#fb-check-rows tr")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent));
  const status = () => document.getElementById("fb-check-status")!.textContent;
  const total = MOTION_CHECK_MS.settle + MOTION_CHECK_MS.idle + 9 * (MOMENT_MS.leaf + MOTION_CHECK_MS.gap + 300);

  it("plays every moment in turn, in its costliest form, and fills in a row for each", () => {
    check();
    const seen: string[] = [];
    for (let t = 0; t < total; t += 100) {
      vi.advanceTimersByTime(100);
      const c = house().className;
      if (c !== "house" && seen[seen.length - 1] !== c) seen.push(c);
    }
    expect(seen.map((c) => c.replace(/ m-(ltr|rtl)/, ""))).toEqual(["house m-leaf", "house m-seed", "house m-head m-tail2", "house m-rabbit", "house m-robin", "house m-smoke m-smoke3"]);
    const r = rows();
    expect(r.map((cells) => cells[0])).toEqual(MOTION_CHECK_PLAN.map((p) => p.label));
    expect(r[0]).toEqual(["Nothing moving", "63", "16 ms", expect.stringMatching(/^0 of \d+$/), "Not available", "Smooth"]);
    expect(r.at(-1)).toEqual(["Owl (night only)", "", "", "", "", "Not played at this time of day"]);
    expect(status()).toMatch(/^Done\./);
    expect(window.location.pathname).toBe("/board");
  });

  it("holds the scheduler and the minute's reload while it runs and while the results are up, then lets go", () => {
    check();
    expect(moments().busy()).toBe(true);
    vi.advanceTimersByTime(total);
    expect(status()).toMatch(/^Done\./);
    expect(moments().busy()).toBe(true);
    vi.advanceTimersByTime(MOTION_CHECK_MS.keep);
    expect(moments().busy()).toBe(false);
  });

  it("at night measures the horse, the smoke and the owl, and lists the rest as not played", () => {
    check({ night: true });
    vi.advanceTimersByTime(total);
    const played = rows().filter((cells) => cells[1] !== "").map((cells) => cells[0]);
    expect(played).toEqual(["Nothing moving", "Horse, head and tail", "Smoke, three wisps", "Owl (night only)"]);
  });

  it("says so, and plays nothing, with reduced motion", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q === "(prefers-reduced-motion: reduce)" }));
    check();
    vi.advanceTimersByTime(total);
    expect(status()).toMatch(/reduced motion/);
    expect(rows()).toEqual([]);
  });
});

describe("header moments on each house (#231)", () => {
  it("plays everything but the horse on the default house, which has no horse", () => {
    load({ settings: DEFAULT_SETTINGS });
    expect(document.getElementById("horse-head")).toBeNull();
    expect(moments().play("horse")).toBe(0);
    for (const kind of ["leaf", "rabbit", "robin", "smoke"]) {
      vi.advanceTimersByTime(60_000);
      expect(moments().play(kind), kind).toBeGreaterThan(0);
    }
  });

  it("leaves out a moment whose spot the drawing doesn't mark, and never plays it", () => {
    const noChimney = { ...HORSE_SETTINGS.house!, spots: { ...HORSE_SETTINGS.house!.spots, chimneyTop: undefined, ridge: undefined } };
    load({ settings: { ...HORSE_SETTINGS, house: noChimney }, night: true });
    expect(document.querySelector(".smoke")).toBeNull();
    expect(document.querySelector(".owl")).toBeNull();
    expect(moments().play("smoke")).toBe(0);
    expect(moments().play("owl")).toBe(0);
    expect(moments().play("horse")).toBeGreaterThan(0);
  });

  it("with the house off, shows no drawing and plays nothing", () => {
    load({ settings: { ...DEFAULT_SETTINGS, house: null } });
    expect(document.querySelector(".house-svg")).toBeNull();
    expect(document.getElementById("fb-house")).toBeNull();
    expect(document.querySelector(".house")).not.toBeNull();
    expect(moments().play("leaf")).toBe(0);
  });
});
