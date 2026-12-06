import { HOUSE_FRAME, type HouseLook, inFrame, type Point } from "./house.js";
import { NO_TOUCHES, type Touches } from "./seasonal.js";

/**
 * The header's little moments (#40): a sycamore leaf or seed drifting across,
 * the horse nodding its head or swishing its tail, the rabbit hopping in to look round, a
 * robin on the right-hand gable, smoke from the central chimney, and at night
 * an owl on the ridge that blinks.
 *
 * Rare and one at a time: MOMENTS_SCRIPT plays one every 1½ to 4 minutes, never
 * two together, by putting a class on the house frame for as long as the
 * moment lasts. Nothing moves without that class, so with no JavaScript, or
 * with prefers-reduced-motion, the header is still. Only transform and
 * opacity are animated. At night (the overnight window, data-night) only the
 * quiet ones: the owl, the smoke and the horse, and in the season the snow;
 * all but the horse dimmer.
 */

/** How long each moment runs, in ms. The CSS and the script both use these. */
export const MOMENT_MS = {
  leaf: 12000,
  seed: 8000,
  head: 2200,
  tail: 2600,
  tail2: 4600,
  rabbit: 7000,
  robin: 9000,
  /** One wisp of smoke; each further wisp starts smokeGap later. */
  wisp: 6000,
  smokeGap: 1600,
  owl: 2400,
  /** The whole snowfall, its last flake included (SNOWFLAKES). */
  snow: 11500,
  balloons: 6000,
} as const;

/** The gap between one moment ending and the next starting, in ms. */
export const MOMENT_GAP_MS = { min: 1.5 * 60 * 1000, max: 4 * 60 * 1000 } as const;

export const DAY_MOMENTS = ["leaf", "horse", "rabbit", "robin", "smoke"] as const;
export const NIGHT_MOMENTS = ["owl", "horse", "smoke"] as const;
/** The part each moment needs in the page: a house without the spot for it doesn't get the part (#231). The leaf needs none. */
export const MOMENT_PARTS: Record<string, string> = { horse: "#horse-head", rabbit: ".rabbit", robin: ".robin", smoke: ".smoke", owl: ".owl" };
/** Moments that only join in on some days (seasonal.ts): snow in the season, day and night; balloons on a birthday, by day only. */
export const SEASONAL_MOMENTS = { snow: "snow", birthday: "balloons" } as const;

// ---- The drawings ----

type P = [number, number];
const r1 = (v: number) => Math.round(v * 10) / 10;
const xy = (p: P) => `${r1(p[0])} ${r1(p[1])}`;
/** A point at a compass angle (degrees clockwise from up) and distance from a centre. */
function polar(c: P, deg: number, r: number): P {
  const a = (deg * Math.PI) / 180;
  return [c[0] + r * Math.sin(a), c[1] - r * Math.cos(a)];
}

/**
 * A sycamore leaf, line style, 32 × 32: five pointed lobes (the two at the
 * base small) with a toothed edge, a vein to each lobe and a stalk.
 */
export function sycamoreLeafPath(): string {
  const c: P = [16, 17];
  const lobes = [
    { at: -120, len: 7 },
    { at: -62, len: 13 },
    { at: 0, len: 13 },
    { at: 62, len: 13 },
    { at: 120, len: 7 },
  ];
  const sinuses = [
    { at: -165, r: 2.5 },
    { at: -92, r: 4 },
    { at: -31, r: 5.5 },
    { at: 31, r: 5.5 },
    { at: 92, r: 4 },
    { at: 165, r: 2.5 },
  ];
  // Teeth along an edge: every other point pushed out, away from the lobe's middle line.
  const toothed = (a: P, b: P, tip: P): P[] => {
    const out: P[] = [];
    const [ax, ay] = [tip[0] - c[0], tip[1] - c[1]];
    const axisLen = Math.hypot(ax, ay);
    for (let i = 1; i < 4; i++) {
      const t = i / 4;
      const p: P = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      if (i % 2 === 1) {
        const along = ((p[0] - c[0]) * ax + (p[1] - c[1]) * ay) / axisLen;
        const foot: P = [c[0] + (ax / axisLen) * along, c[1] + (ay / axisLen) * along];
        const [dx, dy] = [p[0] - foot[0], p[1] - foot[1]];
        const d = Math.hypot(dx, dy) || 1;
        out.push([p[0] + (dx / d) * 0.9, p[1] + (dy / d) * 0.9]);
      } else out.push(p);
    }
    return out;
  };
  const pts: P[] = [];
  const tips: P[] = [];
  lobes.forEach((lobe, i) => {
    const s0 = polar(c, sinuses[i]!.at, sinuses[i]!.r);
    const s1 = polar(c, sinuses[i + 1]!.at, sinuses[i + 1]!.r);
    const tip = polar(c, lobe.at, lobe.len);
    tips.push(tip);
    if (i === 0) pts.push(s0);
    pts.push(...toothed(s0, tip, tip), tip, ...toothed(tip, s1, tip), s1);
  });
  const outline = `M${pts.map(xy).join("L")}Z`;
  const veins = tips.map((t) => `M${xy(c)}L${xy(t)}`).join("");
  return `${outline}${veins}M16 19.4L16 30`;
}

const LINE = { fill: "none", stroke: "currentColor", "stroke-linecap": "round", "stroke-linejoin": "round" } as const;

function Leaf() {
  return (
    <svg class="leaf" width="30" height="30" viewBox="0 0 32 32" stroke-width="1.3" {...LINE} aria-hidden="true">
      <path d={sycamoreLeafPath()} />
    </svg>
  );
}

/** A sycamore seed: a pair of winged keys, joined at the nuts. */
function Seed() {
  return (
    <svg class="seed" width="28" height="28" viewBox="0 0 32 32" stroke-width="1.3" {...LINE} aria-hidden="true">
      <circle cx="13.6" cy="19" r="2.2" />
      <circle cx="18.4" cy="19" r="2.2" />
      <path d="M12.4 17.4C8 15.4 3.4 11.4 3.2 6.2C5.6 4.2 9.6 6.4 12.2 11C13.2 13 13.8 15 14 16.9M12.6 16.6C9.4 13.6 6.4 10.4 4.8 7.4" />
      <path d="M19.6 17.4C24 15.4 28.6 11.4 28.8 6.2C26.4 4.2 22.4 6.4 19.8 11C18.8 13 18.2 15 18 16.9M19.4 16.6C22.6 13.6 25.6 10.4 27.2 7.4" />
    </svg>
  );
}

/**
 * The rabbit (#163), in two poses that share one 34 × 30 box (feet at y 27.6),
 * shown at 28 px, about half the horse's length: any smaller is lost on the wall.
 *
 * Side on, facing right (the lane mirrors it for right to left), in parts that
 * move as it hops: the ears (laid back, or up when it stops), the long hind
 * foot, the short front leg, and the body with its haunch, tail and eye. Each
 * part turns about RABBIT_PIVOTS. And sitting up, facing the viewer, for when
 * it stops and looks out of the screen.
 */
export const RABBIT = { width: 28, height: 24.7, feet: 27.6 / 30 } as const;

/** Where each moving part of the side-on rabbit turns, in its own units. */
export const RABBIT_PIVOTS = { ears: [25.4, 12.2], hind: [9.6, 27], fore: [24, 21.4], faceEar: [20.6, 9] } as const;

function Rabbit() {
  return (
    <svg class="rabbit" width={RABBIT.width} height={RABBIT.height} viewBox="0 0 34 30" stroke-width="2" {...LINE} aria-hidden="true">
      <g class="rb-side">
        <path class="rb-ears solid" d="M24.2 12.2C21.5 9.5 18.6 6 17.6 3.4C19.8 3.6 23 7 25.6 11.4M25.6 11.6C24 8.6 22 5 21.4 2.2C23.6 2.8 26.4 7 27.4 11.2" />
        <path class="rb-fore solid" d="M23 22L22.4 27.6L24.8 27.6C24.6 26 24.6 24.2 25 22.4" />
        <path class="solid" d="M10.4 26.6C6 25.6 5.2 22.2 7 19.6C9.5 16 15 15.6 20.5 14.8C22 14.2 22.8 13.2 24.4 12.2C26 11.2 28.6 11.4 30 12.6C31.2 13.6 31.6 15.4 31 16.6C30.2 18.4 27.6 19.2 25.6 19.6C25 21.4 24.4 23.2 23.8 24.6C20.5 25.4 16.5 26.4 14 26.2C12.8 26.6 11.6 26.8 10.4 26.6ZM14 25.6C11 25 9.6 22.5 11 19.8" />
        <path class="rb-hind solid" d="M9 27.6L17 27.6C17 26.4 15.6 25.8 14 25.6L10.4 25.2" />
        <circle class="solid" cx="5.4" cy="20" r="1.9" />
        <circle cx="28.2" cy="14.4" r="1" fill="currentColor" stroke="none" />
      </g>
      <g class="rb-face">
        <path class="solid" d="M16.4 9.4C14.8 6.4 14.6 2.4 15.8 1.4C17.2 0.6 18.4 4.6 18.4 8.6" />
        <path class="rb-face-ear solid" d="M21.6 9.4C23.2 6.4 23.4 2.4 22.2 1.4C20.8 0.6 19.6 4.6 19.6 8.6" />
        <path class="solid" d="M19 16.4C14.6 16.4 13 20.4 13.4 24C13.6 26.4 15 27.6 16.4 27.6L21.6 27.6C23 27.6 24.4 26.4 24.6 24C25 20.4 23.4 16.4 19 16.4ZM17 23.4C16.8 25.4 17 26.8 17.6 27.6M21 23.4C21.2 25.4 21 26.8 20.4 27.6" />
        <circle class="solid" cx="19" cy="12.6" r="4.4" />
        <circle cx="17.3" cy="12.2" r="0.9" fill="currentColor" stroke="none" />
        <circle cx="20.7" cy="12.2" r="0.9" fill="currentColor" stroke="none" />
        <circle cx="19" cy="14.7" r="0.6" fill="currentColor" stroke="none" />
      </g>
    </svg>
  );
}

/** A robin, facing left, with its wing apart so it can flap. 24 × 20; feet at y 18. */
function Robin() {
  return (
    <svg class="robin" width="18" height="15" viewBox="0 0 24 20" stroke-width="1.5" {...LINE} aria-hidden="true">
      <path d="M5 8C5 5.5 8.5 4.5 10 6.5C12.5 6 16 6.5 18.5 9L23 8L22 11L18 11C16 14.5 12 15.5 9 14C6 13 4.5 11 5 8ZM5 8L2.5 8.6L5.1 9.4M5.6 10C7 12.5 9.5 13.2 11.5 12.6M11 14.6L10.5 18M13 14.8L13.2 18" />
      <circle cx="6.8" cy="7.6" r="0.6" fill="currentColor" stroke="none" />
      <path class="robin-wing" d="M10.5 8.5C13 8 16 9 18 11C15.5 11.5 12.5 11 10.5 8.5Z" />
    </svg>
  );
}

/** A small owl, 14 × 16, feet at the bottom. */
function Owl() {
  return (
    <svg class="owl" width="14" height="16" viewBox="0 0 14 16" stroke-width="1.1" {...LINE} aria-hidden="true">
      <path d="M3 15C1.5 10 2 5 3.5 3L3 0.8L5.5 2.4C6.5 2 7.5 2 8.5 2.4L11 0.8L10.5 3C12 5 12.5 10 11 15ZM7 6.6L7 8.2M4 9C5 11 5 13 5.5 14.5M10 9C9 11 9 13 8.5 14.5" />
      <g class="owl-eyes">
        <circle cx="5.2" cy="5.6" r="1.6" />
        <circle cx="8.8" cy="5.6" r="1.6" />
      </g>
    </svg>
  );
}

/**
 * Snowflakes for the snowfall: where each starts across the frame (px),
 * when (ms after the start) and how long it falls (ms), and which way it
 * sways. Fixed, so the snowfall looks the same each time and tests can rely
 * on it.
 */
export const SNOWFLAKES = [
  { left: 18, delay: 0, fall: 7000, sway: "a" },
  { left: 52, delay: 1800, fall: 6500, sway: "b" },
  { left: 84, delay: 600, fall: 7500, sway: "a" },
  { left: 118, delay: 3200, fall: 6800, sway: "b" },
  { left: 146, delay: 1200, fall: 7200, sway: "b" },
  { left: 180, delay: 2600, fall: 6600, sway: "a" },
  { left: 212, delay: 400, fall: 7400, sway: "a" },
  { left: 240, delay: 3800, fall: 7000, sway: "b" },
  { left: 268, delay: 1500, fall: 6900, sway: "a" },
  { left: 300, delay: 2900, fall: 7300, sway: "b" },
  { left: 330, delay: 800, fall: 6700, sway: "b" },
  { left: 358, delay: 3500, fall: 7100, sway: "a" },
  { left: 386, delay: 2100, fall: 7500, sway: "a" },
  { left: 404, delay: 4000, fall: 6600, sway: "b" },
] as const;

function Snowfall() {
  return (
    <div class="snowfall" aria-hidden="true">
      {SNOWFLAKES.map((_, i) => (
        <svg class={`mo flake f${i + 1}`} width="7" height="7" viewBox="0 0 14 14" stroke-width="1.8" {...LINE}>
          <path d="M7 1.5L7 12.5M2.2 4.2L11.8 9.8M2.2 9.8L11.8 4.2" />
        </svg>
      ))}
    </div>
  );
}

/** A spot in the drawing (SVG units) as frame px, nudged by dx, dy px. */
function pt(look: HouseLook, spot: Point, dx = 0, dy = 0): P {
  const f = inFrame(look, spot[0], spot[1]);
  return [f.left + dx, f.top + dy];
}

/** A point on a quadratic curve and its unit direction there. */
function onCurve(a: P, c: P, b: P, t: number): { p: P; d: P } {
  const u = 1 - t;
  const p: P = [u * u * a[0] + 2 * u * t * c[0] + t * t * b[0], u * u * a[1] + 2 * u * t * c[1] + t * t * b[1]];
  const dx = 2 * u * (c[0] - a[0]) + 2 * t * (b[0] - c[0]);
  const dy = 2 * u * (c[1] - a[1]) + 2 * t * (b[1] - c[1]);
  const len = Math.hypot(dx, dy) || 1;
  return { p, d: [dx / len, dy / len] };
}

/**
 * Bunting for a birthday: two sagging strings of little flags, from the left
 * gable's stack to the central chimney and on to the right gable's stack.
 * Every other flag is filled. Drawn in frame px.
 */
export function buntingPaths(look: HouseLook): { line: string; flags: string; filled: string } | null {
  const { leftGable, chimneyTop, rightGable } = look.spots;
  if (!leftGable || !chimneyTop || !rightGable) return null;
  const spans: [P, P][] = [
    [pt(look, leftGable, 0, 1.5), pt(look, chimneyTop, -3.8, 1)],
    [pt(look, chimneyTop, 3.8, 1), pt(look, rightGable, -6, 1.5)],
  ];
  const SAG = 10;
  let line = "";
  const flags: string[] = [];
  const filled: string[] = [];
  for (const [a, b] of spans) {
    const c: P = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + 2 * SAG];
    line += `M${xy(a)}Q${xy(c)} ${xy(b)}`;
    const n = Math.max(3, Math.floor(Math.hypot(b[0] - a[0], b[1] - a[1]) / 11));
    for (let i = 1; i < n; i++) {
      const { p, d } = onCurve(a, c, b, i / n);
      const down: P = [-d[1], d[0]];
      const tri = `M${xy([p[0] - d[0] * 3, p[1] - d[1] * 3])}L${xy([p[0] + d[0] * 3, p[1] + d[1] * 3])}L${xy([p[0] + down[0] * 7, p[1] + down[1] * 7])}Z`;
      (i % 2 ? filled : flags).push(tri);
    }
  }
  return { line, flags: flags.join(""), filled: filled.join("") };
}

function Bunting(props: { look: HouseLook }) {
  const b = buntingPaths(props.look);
  if (!b) return null;
  return (
    <svg class="bunting" width={HOUSE_FRAME.width} height={HOUSE_FRAME.height} viewBox={`0 0 ${HOUSE_FRAME.width} ${HOUSE_FRAME.height}`} stroke-width="0.9" {...LINE} aria-hidden="true">
      <path d={b.line} />
      <path d={b.flags} />
      <path d={b.filled} fill="currentColor" />
    </svg>
  );
}

/**
 * Three balloons for a birthday, tied to the left gable's stack and floating
 * up into the sky to its right. 40 × 32 px; the knot is at BALLOON_KNOT.
 */
export const BALLOON_KNOT = [4.3, 26.5] as const;

function Balloons() {
  const [kx, ky] = BALLOON_KNOT;
  const balloons: [number, number][] = [
    [16, 9],
    [26.5, 6.5],
    [34.5, 11.5],
  ];
  const d = balloons
    .map(([x, y]) => {
      const b = y + 6;
      return (
        `M${x - 5} ${y}C${x - 5} ${y - 4} ${x - 2.6} ${y - 6} ${x} ${y - 6}C${x + 2.6} ${y - 6} ${x + 5} ${y - 4} ${x + 5} ${y}C${x + 5} ${y + 3.4} ${x + 2.2} ${b} ${x} ${b}C${x - 2.2} ${b} ${x - 5} ${y + 3.4} ${x - 5} ${y}Z` +
        `M${x - 1} ${b + 1.2}L${x} ${b}L${x + 1} ${b + 1.2}` +
        `M${x - 2.8} ${y - 2.4}C${x - 2.4} ${y - 3.6} ${x - 1.4} ${y - 4.2} ${x - 0.4} ${y - 4.3}` +
        `M${x} ${b + 1.2}Q${(x + kx) / 2 + 2} ${(b + ky) / 2 + 3} ${kx} ${ky}`
      );
    })
    .join("");
  return (
    <svg class="balloons" width="40" height="32" viewBox="0 0 40 32" stroke-width="1.1" {...LINE} aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

function Wisp(props: { n: number }) {
  return (
    <svg class={`mo wisp w${props.n}`} width="8" height="26" viewBox="0 0 8 26" stroke-width="1.2" {...LINE} aria-hidden="true">
      <path d="M4 25C1 20 7 16 4 11C1 7 6 4 4 1" />
    </svg>
  );
}

/**
 * Everything the moments move, laid over the drawing. All of it is hidden
 * (or, for the owl, still) until MOMENTS_SCRIPT plays a moment.
 */
export function Moments(props: { night: boolean; touches?: Touches; look: HouseLook }) {
  const touches = props.touches ?? NO_TOUCHES;
  const { look } = props;
  const { chimneyTop, rightGable, ridge, ground, courtyard, leftGable } = look.spots;
  return (
    <>
      {/* The leaf, seed and rabbit cross either way: the lane is mirrored for right to left. */}
      <div class="mo-lane" aria-hidden="true">
        <div class="mo leaf-drift">
          <Leaf />
        </div>
        <div class="mo seed-drift">
          <Seed />
        </div>
        {ground ? (
          <div class="mo rabbit-run">
            <div class="rabbit-turn">
              <Rabbit />
            </div>
          </div>
        ) : null}
      </div>
      {rightGable ? (
        <div class="mo robin-fly" aria-hidden="true">
          <div class="robin-look">
            <Robin />
          </div>
        </div>
      ) : null}
      {chimneyTop ? (
        <div class="smoke" aria-hidden="true">
          <Wisp n={1} />
          <Wisp n={2} />
          <Wisp n={3} />
        </div>
      ) : null}
      {props.night && ridge ? <Owl /> : null}
      {touches.tree && courtyard ? <Tree look={look} /> : null}
      {touches.snow ? <Snowfall /> : null}
      {touches.birthday ? <Bunting look={look} /> : null}
      {touches.birthday && leftGable ? <Balloons /> : null}
    </>
  );
}

/**
 * A Christmas tree for the run-up to Christmas (seasonal.ts), standing in the
 * courtyard between the lower window and the door. Drawn in the house's own
 * units and shown at its scale, so its lines match the drawing: a star, three
 * tiers, a trunk in a tub and a few still lights. 18 × 22; the tub's base is at
 * TREE.base.
 */
export const TREE = { width: 18, height: 22, base: [9, 21.6] } as const;

function Tree(props: { look: HouseLook }) {
  const star = Array.from({ length: 10 }, (_, i) => xy(polar([9, 2.1], i * 36, i % 2 ? 0.8 : 1.9)));
  const lights: P[] = [
    [8, 7.4],
    [10.6, 10.2],
    [6.4, 12.4],
    [11.8, 14.6],
    [8.6, 16.2],
    [4.8, 17.4],
    [13.6, 17.8],
  ];
  return (
    <svg class="tree" width={r1(TREE.width * props.look.scale)} height={r1(TREE.height * props.look.scale)} viewBox={`0 0 ${TREE.width} ${TREE.height}`} stroke-width="1.1" {...LINE} aria-hidden="true">
      <path d={`M${star.join("L")}Z`} />
      <path d="M9 4.4L5.2 9.6L7.2 9.6L3.6 14.2L6 14.2L1.4 18.8L16.6 18.8L12 14.2L14.4 14.2L10.8 9.6L12.8 9.6ZM8 18.8L8 19.6M10 18.8L10 19.6M6.6 19.6L11.4 19.6L10.8 21.6L7.2 21.6Z" />
      {lights.map(([x, y]) => (
        <circle cx={x} cy={y} r="0.55" fill="currentColor" stroke="none" />
      ))}
    </svg>
  );
}

// ---- The CSS ----


/** Keyframe stops for a wing that flaps (up, down, up...) between two points of a run, given in %. */
function flaps(from: number, to: number, step = 2.5): string {
  const stops: string[] = [];
  for (let p = from, up = false; p <= to + 1e-9; p += step, up = !up) {
    stops.push(`${r1(p)}% { transform: rotate(${up ? -55 : 0}deg); }`);
  }
  return stops.join(" ");
}

const s = (ms: number) => `${ms / 1000}s`;

/**
 * The rabbit's visit (#163), in ms from the start: a few hops in from the
 * edge, a stop with its ears up, a turn to look out at the room, then a turn
 * back and the same hops out the way it came. Each hop crouches, pushes off
 * with the hind foot, reaches forward with the front leg and lands.
 */
export const RABBIT_VISIT = {
  /** Where it starts and ends, off the frame, and how far each hop carries it, in px. */
  from: -40,
  hopPx: 30,
  hops: 4,
  hopMs: 520,
  /** Ears up once it has stopped. */
  earsUp: [2180, 2400],
  /** Turns to face the viewer, and back again facing the way it came. */
  face: [2500, 2650],
  back: [4300, 4450],
  /** One flick of an ear while it looks out. */
  flick: 3300,
  earsDown: [4600, 4800],
  out: 4900,
} as const;

/** The stops of one hop, as fractions of it: the crouch, the push off, the flight and the landing. */
const HOP_F = [0, 0.1, 0.2, 0.35, 0.5, 0.65, 0.8, 0.9, 1] as const;
const HOP_POSE = {
  /** The whole rabbit: up (px), nose up or down (deg), stretched along and squashed. */
  body: [[0, 0, 1, 1], [1, 0, 1.06, 0.9], [-2.5, -14, 1.04, 0.98], [-6.2, -8, 1.08, 0.96], [-7.5, 0, 1.08, 0.96], [-6.2, 6, 1.04, 0.98], [-2.6, 12, 1, 1], [0.6, 4, 1.05, 0.92], [0, 0, 1, 1]],
  /** The hind foot swings down and back as it pushes off, then tucks in. */
  hind: [0, -8, 95, 80, 55, 20, -5, 0, 0],
  /** The front leg trails, then reaches forward for the landing. */
  fore: [0, 10, 25, 5, -25, -40, -30, 0, 0],
  /** The ears lag behind the body. */
  ears: [0, 4, -12, -10, -6, 0, 6, 4, 0],
} as const;

function rabbitKeyframes(): string {
  const v = RABBIT_VISIT;
  const total = MOMENT_MS.rabbit;
  const pc = (ms: number) => `${Math.round((ms / total) * 10000) / 100}%`;
  const hopStarts = (start: number) => Array.from({ length: v.hops }, (_, i) => start + i * v.hopMs);
  const hopsIn = hopStarts(0);
  const hopsOut = hopStarts(v.out);
  const each = (fn: (ms: number, i: number) => string) => [...hopsIn, ...hopsOut].flatMap((h) => HOP_F.map((f, i) => fn(h + f * v.hopMs, i))).join(" ");
  const rot = (deg: number) => `{ transform: rotate(${deg}deg); }`;

  // Along the ground: only while in the air (from the push off to the landing).
  const stopX = v.from + v.hops * v.hopPx;
  const run: string[] = [`0% { opacity: 1; transform: translateX(${v.from}px); }`];
  hopsIn.forEach((h, i) => run.push(`${pc(h + 0.2 * v.hopMs)} { transform: translateX(${v.from + i * v.hopPx}px); }`, `${pc(h + 0.9 * v.hopMs)} { transform: translateX(${v.from + (i + 1) * v.hopPx}px); }`));
  hopsOut.forEach((h, i) => run.push(`${pc(h + 0.2 * v.hopMs)} { transform: translateX(${stopX - i * v.hopPx}px); }`, `${pc(h + 0.9 * v.hopMs)} { transform: translateX(${stopX - (i + 1) * v.hopPx}px); }`));
  run.push(`100% { opacity: 1; transform: translateX(${v.from}px); }`);

  const body = each((ms, i) => {
    const [y, deg, sx, sy] = HOP_POSE.body[i]!;
    return `${pc(ms)} { transform: translateY(${y}px) rotate(${deg}deg) scale(${sx}, ${sy}); }`;
  });
  const ears = [
    ...hopsIn.flatMap((h) => HOP_F.map((f, i) => `${pc(h + f * v.hopMs)} ${rot(HOP_POSE.ears[i]!)}`)),
    `${pc(v.earsUp[0])} ${rot(0)}`,
    `${pc(v.earsUp[1])}, ${pc(v.earsDown[0])} ${rot(26)}`,
    `${pc(v.earsDown[1])} ${rot(0)}`,
    ...hopsOut.flatMap((h) => HOP_F.map((f, i) => `${pc(h + f * v.hopMs)} ${rot(HOP_POSE.ears[i]!)}`)),
  ].join(" ");

  return [
    `@keyframes fb-rabbit-run { ${run.join(" ")} }`,
    `@keyframes fb-rabbit-hop { 0% { transform: translateY(0px) rotate(0deg) scale(1, 1); } ${body} 100% { transform: translateY(0px) rotate(0deg) scale(1, 1); } }`,
    `@keyframes fb-rabbit-hind { 0%, 100% ${rot(0)} ${each((ms, i) => `${pc(ms)} ${rot(HOP_POSE.hind[i]!)}`)} }`,
    `@keyframes fb-rabbit-fore { 0%, 100% ${rot(0)} ${each((ms, i) => `${pc(ms)} ${rot(HOP_POSE.fore[i]!)}`)} }`,
    `@keyframes fb-rabbit-ears { 0%, 100% ${rot(0)} ${ears} }`,
    `@keyframes fb-rabbit-side { 0%, ${pc(v.face[0])}, ${pc(v.back[1])}, 100% { opacity: 1; } ${pc(v.face[1])}, ${pc(v.back[0])} { opacity: 0; } }`,
    `@keyframes fb-rabbit-face { 0%, ${pc(v.face[0])}, ${pc(v.back[1])}, 100% { opacity: 0; } ${pc(v.face[1])}, ${pc(v.back[0])} { opacity: 1; } }`,
    `@keyframes fb-rabbit-flick { 0%, ${pc(v.flick)}, ${pc(v.flick + 120)}, ${pc(v.flick + 280)}, 100% ${rot(0)} ${pc(v.flick + 60)} ${rot(16)} ${pc(v.flick + 200)} ${rot(10)} }`,
    // Faces the way it came once it is facing the viewer, so the turn is hidden.
    `@keyframes fb-rabbit-turn { 0% { transform: scaleX(1); } ${pc((v.face[1] + v.back[0]) / 2)}, 100% { transform: scaleX(-1); } }`,
  ].join("\n  ");
}

const pivot = (at: readonly [number, number]) => `transform-box: view-box; transform-origin: ${at[0]}px ${at[1]}px;`;

/**
 * The moments' CSS. Every animation is under a moment class on .house, which
 * only MOMENTS_SCRIPT adds; keyframes only change transform and opacity. A
 * test checks both.
 */
export const MOMENTS_CSS = `
  .house .mo, .house .smoke, .house .mo-lane { pointer-events: none; }
  .house .mo { position: absolute; left: 0; top: 0; opacity: 0; }
  .house .mo-lane { position: absolute; left: 0; top: 0; width: ${HOUSE_FRAME.width}px; height: ${HOUSE_FRAME.height}px; }
  .house.m-rtl .mo-lane { transform: scaleX(-1); }
  .house .leaf, .house .seed, .house .rabbit, .house .robin, .house .owl { display: block; }

  /* Leaf: drifts across and down, swaying and slowly turning. */
  .house.m-leaf .leaf-drift { animation: fb-leaf-drift ${s(MOMENT_MS.leaf)} linear; }
  .house.m-leaf .leaf { animation: fb-leaf-sway ${s(MOMENT_MS.leaf)} ease-in-out; }
  @keyframes fb-leaf-drift { 0% { opacity: 0; transform: translate(-34px, 6px); } 8% { opacity: 1; } 25% { transform: translate(80px, 42px); } 50% { transform: translate(190px, 72px); } 75% { transform: translate(300px, 112px); } 90% { opacity: 1; } 100% { opacity: 0; transform: translate(430px, 150px); } }
  @keyframes fb-leaf-sway { 0% { transform: translateX(-6px) rotate(-25deg); } 12.5% { transform: translateX(6px) rotate(20deg); } 25% { transform: translateX(-6px) rotate(-5deg); } 37.5% { transform: translateX(6px) rotate(45deg); } 50% { transform: translateX(-6px) rotate(20deg); } 62.5% { transform: translateX(6px) rotate(75deg); } 75% { transform: translateX(-6px) rotate(50deg); } 87.5% { transform: translateX(6px) rotate(105deg); } 100% { transform: translateX(-4px) rotate(85deg); } }

  /* Sycamore seed: spins as it falls. */
  .house.m-seed .seed-drift { animation: fb-seed-fall ${s(MOMENT_MS.seed)} linear; }
  .house.m-seed .seed { animation: fb-spin ${s(MOMENT_MS.seed)} linear; }
  @keyframes fb-seed-fall { 0% { opacity: 0; transform: translate(40px, -30px); } 8% { opacity: 1; } 92% { opacity: 1; } 100% { opacity: 0; transform: translate(230px, 230px); } }
  @keyframes fb-spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(1800deg); } }

  /* Horse: the head turns about the base of the neck, the tail about the dock (the drawing's data-pivot; momentsPlaceCss sets each house's). */
  .house.m-head #horse-head { animation: fb-head ${s(MOMENT_MS.head)} ease-in-out; }
  .house.m-tail #horse-tail { animation: fb-tail ${s(MOMENT_MS.tail)} ease-in-out; }
  .house.m-tail2 #horse-tail { animation: fb-tail2 ${s(MOMENT_MS.tail2)} ease-in-out; }
  /* A nod: clockwise turns the head down (it sits up and right of the pivot). */
  @keyframes fb-head { 0%, 100% { transform: rotate(0deg); } 18% { transform: rotate(6deg); } 34% { transform: rotate(-1.5deg); } 52% { transform: rotate(6.5deg); } 70% { transform: rotate(0deg); } 85% { transform: rotate(3deg); } }
  @keyframes fb-tail { 0%, 100% { transform: rotate(0deg); } 45% { transform: rotate(12deg); } }
  @keyframes fb-tail2 { 0%, 50%, 100% { transform: rotate(0deg); } 24% { transform: rotate(12deg); } 74% { transform: rotate(9deg); } }

  /* Rabbit: hops in along the front ground line, stops, looks out, and hops back the way it came (RABBIT_VISIT). */
  /* Filled with the header green, so it hides the lines behind it (it only runs by day). */
  .house .rabbit .solid { fill: var(--header-green); }
  .house .rabbit { transform-origin: 50% 80%; }
  .house .rb-ears { ${pivot(RABBIT_PIVOTS.ears)} }
  .house .rb-hind { ${pivot(RABBIT_PIVOTS.hind)} }
  .house .rb-fore { ${pivot(RABBIT_PIVOTS.fore)} }
  .house .rb-face-ear { ${pivot(RABBIT_PIVOTS.faceEar)} }
  .house .rb-face { opacity: 0; }
  .house.m-rabbit .rabbit-run { animation: fb-rabbit-run ${s(MOMENT_MS.rabbit)} linear; }
  .house.m-rabbit .rabbit-turn { animation: fb-rabbit-turn ${s(MOMENT_MS.rabbit)} step-end; }
  .house.m-rabbit .rabbit { animation: fb-rabbit-hop ${s(MOMENT_MS.rabbit)} linear; }
  .house.m-rabbit .rb-hind { animation: fb-rabbit-hind ${s(MOMENT_MS.rabbit)} linear; }
  .house.m-rabbit .rb-fore { animation: fb-rabbit-fore ${s(MOMENT_MS.rabbit)} linear; }
  .house.m-rabbit .rb-ears { animation: fb-rabbit-ears ${s(MOMENT_MS.rabbit)} linear; }
  .house.m-rabbit .rb-side { animation: fb-rabbit-side ${s(MOMENT_MS.rabbit)} linear; }
  .house.m-rabbit .rb-face { animation: fb-rabbit-face ${s(MOMENT_MS.rabbit)} linear; }
  .house.m-rabbit .rb-face-ear { animation: fb-rabbit-flick ${s(MOMENT_MS.rabbit)} linear; }
  ${rabbitKeyframes()}

  /* Robin: lands on the right-hand gable, hops once, looks round, flies off. */
  .house .robin-look { transform-origin: 50% 50%; }
  .house .robin-wing { transform-box: fill-box; transform-origin: 0 0; }
  .house.m-robin .robin-fly { animation: fb-robin ${s(MOMENT_MS.robin)} ease-out; }
  .house.m-robin .robin-look { animation: fb-look ${s(MOMENT_MS.robin)} step-end; }
  .house.m-robin .robin-wing { animation: fb-flap ${s(MOMENT_MS.robin)} linear; }
  @keyframes fb-robin { 0% { opacity: 0; transform: translate(90px, -40px); } 4% { opacity: 1; } 28% { transform: translate(0, 0); } 36% { transform: translate(-3px, -5px); } 42% { transform: translate(-6px, 0); } 80% { transform: translate(-6px, 0); } 96% { opacity: 1; } 100% { opacity: 0; transform: translate(80px, -50px); } }
  @keyframes fb-look { 0% { transform: scaleX(1); } 52% { transform: scaleX(-1); } 66% { transform: scaleX(1); } }
  @keyframes fb-flap { ${flaps(0, 27.5)} 30%, 80% { transform: rotate(0deg); } ${flaps(82.5, 100)} }

  /* Smoke: thin wisps rise from the central chimney and fade. */
  .house .smoke { position: absolute; left: 0; top: 0; }
  .house .wisp { transform-origin: 50% 100%; }
  .house.m-smoke .w1, .house.m-smoke2 .w2, .house.m-smoke3 .w2, .house.m-smoke3 .w3 { animation: fb-wisp ${s(MOMENT_MS.wisp)} ease-out; }
  .house.m-smoke .w2 { animation-delay: ${s(MOMENT_MS.smokeGap)}; }
  .house.m-smoke .w3 { animation-delay: ${s(2 * MOMENT_MS.smokeGap)}; }
  @keyframes fb-wisp { 0% { opacity: 0; transform: translate(0, 6px) scale(0.5); } 25% { opacity: 0.85; } 100% { opacity: 0; transform: translate(5px, -16px) scale(1.15); } }

  /* Owl (night only): sits on the ridge and now and then blinks slowly. */
  .house .owl { position: absolute; }
  .house .owl-eyes { transform-box: fill-box; transform-origin: 50% 50%; }
  .house.m-owl .owl-eyes { animation: fb-blink ${s(MOMENT_MS.owl)} ease-in-out; }
  @keyframes fb-blink { 0%, 30%, 65%, 100% { transform: scaleY(1); } 40%, 55% { transform: scaleY(0.1); } }

  /* Snow (1 December to 6 January): flakes drift down across the frame, swaying. */
  .house .snowfall { position: absolute; left: 0; top: 0; }
  .house .flake { top: -10px; }
${SNOWFLAKES.map((f, i) => `  .house .flake.f${i + 1} { left: ${f.left}px; }\n  .house.m-snow .flake.f${i + 1} { animation: fb-flake-${f.sway} ${s(f.fall)} linear ${s(f.delay)}; }`).join("\n")}
  @keyframes fb-flake-a { 0% { opacity: 0; transform: translate(0, 0) rotate(0deg); } 10% { opacity: 1; } 35% { transform: translate(7px, 80px) rotate(60deg); } 65% { transform: translate(-4px, 150px) rotate(120deg); } 90% { opacity: 0.9; } 100% { opacity: 0; transform: translate(4px, 240px) rotate(180deg); } }
  @keyframes fb-flake-b { 0% { opacity: 0; transform: translate(0, 0) rotate(0deg); } 10% { opacity: 1; } 35% { transform: translate(-7px, 80px) rotate(-60deg); } 65% { transform: translate(5px, 150px) rotate(-120deg); } 90% { opacity: 0.9; } 100% { opacity: 0; transform: translate(-3px, 240px) rotate(-180deg); } }

  /* Birthday: bunting between the stacks and the chimney, balloons from the left stack (still), which now and then sway. */
  .house .bunting { position: absolute; left: 0; top: 0; pointer-events: none; }
  .house .balloons { position: absolute; transform-origin: ${BALLOON_KNOT[0]}px ${BALLOON_KNOT[1]}px; }
  .house.m-balloons .balloons { animation: fb-balloons ${s(MOMENT_MS.balloons)} ease-in-out; }
  @keyframes fb-balloons { 0%, 100% { transform: rotate(0deg); } 20% { transform: rotate(5deg); } 45% { transform: rotate(-4deg); } 70% { transform: rotate(3deg); } 88% { transform: rotate(-1deg); } }

  /* Christmas tree (8 December to 6 January): still, standing on the courtyard ground. */
  .house .tree { position: absolute; display: block; pointer-events: none; }

  /* Night (the dim window, data-night; not the colour scheme, which is .night): only the quiet ones, and dimmer (the horse is part of the drawing, so it stays as it is). */
  .house[data-night="1"] .smoke, .house[data-night="1"] .owl, .house[data-night="1"] .snowfall, .house[data-night="1"] .tree, .house[data-night="1"] .bunting, .house[data-night="1"] .balloons { opacity: 0.6; }

  @media (prefers-reduced-motion: reduce) { .house, .house * { animation: none !important; } }
`;

// ---- The script ----

/**
 * Where each moment sits on this house (#231): the parts of the moments' CSS
 * that depend on the drawing. Only the spots the drawing marks get a rule;
 * Moments leaves out the rest, so they never play in the wrong place.
 * Built once per drawing.
 */
export function momentsPlaceCss(look: HouseLook): string {
  const cached = placeCache.get(look);
  if (cached !== undefined) return cached;
  const at = (spot: Point, dx = 0, dy = 0) => {
    const p = inFrame(look, spot[0], spot[1]);
    return { left: r1(p.left + dx), top: r1(p.top + dy) };
  };
  const { chimneyTop, rightGable, ridge, ground, courtyard, leftGable } = look.spots;
  const rules: string[] = [];
  if (look.horse) {
    rules.push(`  .house #horse-head { transform-box: view-box; transform-origin: ${look.horse.head[0]}px ${look.horse.head[1]}px; }`);
    rules.push(`  .house #horse-tail { transform-box: view-box; transform-origin: ${look.horse.tail[0]}px ${look.horse.tail[1]}px; }`);
  }
  if (ground) rules.push(`  .house .rabbit-run { top: ${r1(at(ground).top - RABBIT.height * RABBIT.feet)}px; }`);
  if (rightGable) {
    const perch = at(rightGable);
    rules.push(`  .house .robin-fly { left: ${r1(perch.left - 9)}px; top: ${r1(perch.top - 13.5)}px; }`);
  }
  if (chimneyTop) {
    const chimney = at(chimneyTop);
    rules.push(`  .house .wisp { left: ${r1(chimney.left - 4)}px; top: ${r1(chimney.top - 26)}px; }`);
    rules.push(`  .house .wisp.w2 { left: ${r1(chimney.left - 6)}px; }`);
    rules.push(`  .house .wisp.w3 { left: ${r1(chimney.left - 2)}px; }`);
  }
  if (ridge) {
    const r = at(ridge);
    rules.push(`  .house .owl { left: ${r1(r.left - 7)}px; top: ${r1(r.top - 15.5)}px; }`);
  }
  if (leftGable) {
    const k = at(leftGable);
    rules.push(`  .house .balloons { left: ${r1(k.left - BALLOON_KNOT[0])}px; top: ${r1(k.top + 1.5 - BALLOON_KNOT[1])}px; }`);
  }
  if (courtyard) {
    const t = at(courtyard);
    rules.push(`  .house .tree { left: ${r1(t.left - TREE.base[0] * look.scale)}px; top: ${r1(t.top - TREE.base[1] * look.scale)}px; }`);
  }
  const css = rules.join("\n") + "\n";
  placeCache.set(look, css);
  return css;
}
const placeCache = new WeakMap<HouseLook, string>();

/**
 * Plays the moments. The page reloads itself every minute (BOARD_SCRIPT's
 * check), so when the next one is due, the last one played and the leaf's
 * last direction are kept in localStorage. Without storage, each page load
 * plays one with a chance that keeps them about as rare.
 *
 * window.fbMoments.play(kind) plays one by hand; it refuses while another
 * is playing. BOARD_SCRIPT's check doesn't reload while busy() is true, and
 * hold() keeps it busy for the motion check (MOTION_CHECK_SCRIPT).
 */
export const MOMENTS_SCRIPT = `
(function () {
  var MS = ${JSON.stringify(MOMENT_MS)};
  var GAP_MIN = ${MOMENT_GAP_MS.min};
  var GAP_MAX = ${MOMENT_GAP_MS.max};
  var DAY = ${JSON.stringify(DAY_MOMENTS)};
  var NIGHT = ${JSON.stringify(NIGHT_MOMENTS)};
  var SEASONAL = ${JSON.stringify(SEASONAL_MOMENTS)};
  var PART = ${JSON.stringify(MOMENT_PARTS)};
  var KEY = "fb-moments";
  var started = new Date().getTime();
  var running = false;
  var held = false;

  function now() { return new Date().getTime(); }
  function rand(n) { return Math.floor(Math.random() * n); }
  function gap() { return GAP_MIN + rand(GAP_MAX - GAP_MIN + 1); }

  var store = null;
  try { store = window.localStorage; store.getItem(KEY); } catch (err) { store = null; }
  function load() {
    var s = null;
    if (store) { try { s = JSON.parse(store.getItem(KEY) || "null"); } catch (err) { s = null; } }
    if (!s || typeof s !== "object") { s = {}; }
    return {
      next: typeof s.next === "number" ? s.next : null,
      last: typeof s.last === "string" ? s.last : "",
      dir: s.dir === "ltr" || s.dir === "rtl" ? s.dir : ""
    };
  }
  function save() {
    if (!store) { return; }
    try { store.setItem(KEY, JSON.stringify(state)); } catch (err) {}
  }
  var state = load();
  if (state.next === null || state.next > now() + GAP_MAX + 60000) {
    if (store) {
      state.next = now() + gap();
    } else {
      // No storage, so nothing survives the minute's reload: play one in about 1 load in 2.75.
      state.next = Math.random() < 60000 / ((GAP_MIN + GAP_MAX) / 2) ? now() + 3000 + rand(50000) : Infinity;
    }
    save();
  }

  function reduced() {
    return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }
  function house() { return document.getElementById("fb-house"); }

  // What may play now: the night's quiet ones or the day's, with snow in the
  // season (day and night) and balloons on a birthday (by day). The server
  // marks the frame for both; data-night is the overnight window.
  function allowedKinds(el) {
    var night = el.getAttribute("data-night") === "1";
    // Only the moments this house has a place for (Moments leaves out the rest).
    var kinds = (night ? NIGHT : DAY).filter(function (k) { return !PART[k] || el.querySelector(PART[k]); });
    if (el.getAttribute("data-snow") === "1" && el.querySelector(".snowfall")) { kinds.push(SEASONAL.snow); }
    if (night) { return kinds; }
    if (el.getAttribute("data-birthday") === "1" && el.querySelector(".balloons")) { kinds.push(SEASONAL.birthday); }
    return kinds;
  }

  // Plays one moment. Returns how long it runs, in ms, or 0 if it can't play now.
  // The motion check names a variant: "seed" or "leaf"; "both" for the horse; "heavy" smoke.
  function play(kind, variant) {
    var el = house();
    if (running || !el || reduced()) { return 0; }
    if (allowedKinds(el).indexOf(kind) < 0) { return 0; }
    var classes = "", ms = 0;
    if (kind === "leaf") {
      var dir = state.dir === "ltr" ? "rtl" : state.dir === "rtl" ? "ltr" : (rand(2) ? "rtl" : "ltr");
      state.dir = dir;
      var seed = variant ? variant === "seed" : rand(4) === 0;
      classes = (seed ? "m-seed" : "m-leaf") + " m-" + dir;
      ms = seed ? MS.seed : MS.leaf;
    } else if (kind === "horse") {
      var which = variant === "both" ? 4 : rand(5);
      var tail = variant === "both" || rand(2) ? "tail2" : "tail";
      if (which < 2) { classes = "m-head"; ms = MS.head; }
      else if (which < 4) { classes = "m-" + tail; ms = MS[tail]; }
      else { classes = "m-head m-" + tail; ms = Math.max(MS.head, MS[tail]); }
    } else if (kind === "rabbit") {
      classes = "m-rabbit m-" + (rand(2) ? "rtl" : "ltr");
      ms = MS.rabbit;
    } else if (kind === "robin") {
      classes = "m-robin";
      ms = MS.robin;
    } else if (kind === "smoke") {
      var wisps = variant === "heavy" || el.getAttribute("data-smoke") === "heavy" ? 3 : 1 + rand(2);
      classes = "m-smoke" + (wisps > 1 ? " m-smoke" + wisps : "");
      ms = MS.wisp + (wisps - 1) * MS.smokeGap;
    } else if (kind === "owl") {
      classes = "m-owl";
      ms = MS.owl;
    } else if (kind === "snow") {
      classes = "m-snow";
      ms = MS.snow;
    } else if (kind === "balloons") {
      classes = "m-balloons";
      ms = MS.balloons;
    }
    running = true;
    state.last = kind;
    save();
    el.className = "house " + classes;
    el.setAttribute("data-moment", kind);
    setTimeout(function () {
      el.className = "house";
      el.removeAttribute("data-moment");
      running = false;
    }, ms + 300);
    return ms;
  }

  // Any kind but the last one, so the same moment doesn't come twice running.
  function choose(el) {
    var kinds = allowedKinds(el);
    if (kinds.length > 1) { kinds = kinds.filter(function (k) { return k !== state.last; }); }
    return kinds[rand(kinds.length)];
  }

  function tick() {
    var t = now();
    if (running || held || t - started < 3000 || t < state.next || document.hidden) { return; }
    var el = house();
    // Still while something on the strip is red, and always with reduced motion.
    if (!el || reduced() || document.querySelector(".att-red")) {
      state.next = t + gap();
      save();
      return;
    }
    state.next = t + play(choose(el)) + gap();
    save();
  }
  setInterval(tick, 1000);

  // hold(true) stops the scheduler (and, through busy(), the minute's reload) while the motion check runs.
  window.fbMoments = {
    play: play,
    busy: function () { return running || held; },
    hold: function (on) { held = !!on; }
  };
})();
`;

// ---- The motion check (/board?check=moments, linked from /board/screen) ----

/**
 * What the motion check plays, in order, after a few seconds with nothing
 * moving. Each moment's costliest form: the seed, the head and tail
 * together, three wisps of smoke. Moments that don't belong at this time of
 * day (the owl by day; the leaf, rabbit and robin at night) are listed as not played.
 */
export const MOTION_CHECK_PLAN = [
  { kind: "idle", label: "Nothing moving" },
  { kind: "leaf", variant: "leaf", label: "Leaf" },
  { kind: "leaf", variant: "seed", label: "Seed" },
  { kind: "horse", variant: "both", label: "Horse, head and tail" },
  { kind: "rabbit", label: "Rabbit" },
  { kind: "robin", label: "Robin" },
  { kind: "smoke", variant: "heavy", label: "Smoke, three wisps" },
  { kind: "owl", label: "Owl (night only)" },
] as const;

export const MOTION_CHECK_MS = {
  /** Before the first measurement, for the page to settle after loading. */
  settle: 3000,
  /** How long "Nothing moving" is measured. */
  idle: 5000,
  /** Between one moment ending and the next starting. */
  gap: 1500,
  /** How long the results stay up before the board goes back to refreshing itself. */
  keep: 10 * 60 * 1000,
} as const;

/** A frame this much slower than a 60 Hz frame (16.7 ms) means two or more were missed. */
export const SLOW_FRAME_MS = 34;

/** The results panel. The script fills in the rows. */
export function MotionCheck() {
  return (
    <section class="check" id="fb-check">
      <h2>How smoothly the header moments run on this screen</h2>
      <p id="fb-check-status">Starting in a moment. Leave the screen alone until it says Done (about a minute and a half).</p>
      <noscript>
        <p>This check needs JavaScript, and it's off in this browser. With JavaScript off, the header doesn't move at all.</p>
      </noscript>
      <table>
        <thead>
          <tr>
            <th>Moment</th>
            <th>Frames per second</th>
            <th>Slowest frame</th>
            <th>Slow frames (over {SLOW_FRAME_MS} ms)</th>
            <th>Long tasks</th>
            <th>Verdict</th>
          </tr>
        </thead>
        <tbody id="fb-check-rows"></tbody>
      </table>
      <p class="check-note">
        About 60 frames per second is smooth. A long task is a time the browser was busy for more than 50 ms, which shows as a stutter. "Nothing moving" is the screen's own
        baseline. <a href="/board">Back to the board</a>
      </p>
    </section>
  );
}

export const MOTION_CHECK_CSS = `
  .check { margin: 16px 40px 0; padding: 20px 28px; background: #FFFFFF; border: 2px solid #E2DED3; border-radius: 20px; font-size: 20px; }
  .night .check { background: #1A2420; border-color: #2C3833; }
  .check h2 { font-size: 26px; margin: 0 0 8px; }
  .check table { border-collapse: collapse; width: 100%; margin: 12px 0; }
  .check th, .check td { padding: 6px 8px; text-align: left; border-bottom: 1px solid #E2DED3; }
  .night .check th, .night .check td { border-color: #2C3833; }
  .check-note { font-size: 18px; margin: 0; }
`;

/**
 * Plays every moment in turn and measures, for each, the frame rate, the
 * slowest frame, the slow frames and the long tasks (PerformanceObserver),
 * and puts them in the panel. It holds the scheduler and the minute's reload
 * while it runs; when it's done it puts the address back to /board and
 * leaves the results up for MOTION_CHECK_MS.keep before the board refreshes
 * itself again.
 */
export const MOTION_CHECK_SCRIPT = `
(function () {
  var rows = document.getElementById("fb-check-rows");
  var status = document.getElementById("fb-check-status");
  var moments = window.fbMoments;
  if (!rows || !status) { return; }
  if (!moments || !window.requestAnimationFrame || !window.performance) {
    status.textContent = "This browser can't run the check.";
    return;
  }
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    status.textContent = "This screen asks for reduced motion, so the header moments are off and there's nothing to measure.";
    return;
  }
  var PLAN = ${JSON.stringify(MOTION_CHECK_PLAN)};
  var MS = ${JSON.stringify(MOTION_CHECK_MS)};
  var SLOW = ${SLOW_FRAME_MS};

  var longCount = 0, longMs = 0, observing = false;
  try {
    new PerformanceObserver(function (list) {
      var entries = list.getEntries();
      for (var i = 0; i < entries.length; i++) { longCount++; longMs += entries[i].duration; }
    }).observe({ entryTypes: ["longtask"] });
    observing = true;
  } catch (err) {}

  // Frame-to-frame gaps, in ms, for ms milliseconds.
  function measure(ms, done) {
    var gaps = [], last = 0, start = 0;
    longCount = 0;
    longMs = 0;
    function frame(t) {
      if (!start) { start = t; }
      if (last) { gaps.push(t - last); }
      last = t;
      if (t - start < ms) { window.requestAnimationFrame(frame); } else { done(gaps); }
    }
    window.requestAnimationFrame(frame);
  }

  function row(cells) {
    var tr = document.createElement("tr");
    for (var i = 0; i < cells.length; i++) {
      var td = document.createElement("td");
      td.textContent = cells[i];
      tr.appendChild(td);
    }
    rows.appendChild(tr);
  }

  function report(label, gaps) {
    var total = 0, worst = 0, slow = 0;
    for (var i = 0; i < gaps.length; i++) {
      total += gaps[i];
      if (gaps[i] > worst) { worst = gaps[i]; }
      if (gaps[i] > SLOW) { slow++; }
    }
    var fps = total ? Math.round(gaps.length * 1000 / total) : 0;
    var verdict = fps >= 50 && slow <= Math.max(1, gaps.length / 50) && longCount === 0 ? "Smooth" : fps >= 40 ? "A little uneven" : "Struggling";
    row([label, String(fps), Math.round(worst) + " ms", slow + " of " + gaps.length, observing ? longCount + " (" + Math.round(longMs) + " ms)" : "Not available", verdict]);
  }

  var step = 0;
  function next() {
    if (step >= PLAN.length) { finish(); return; }
    var item = PLAN[step++];
    status.textContent = "Measuring: " + item.label + "...";
    if (item.kind === "idle") {
      measure(MS.idle, function (gaps) { report(item.label, gaps); setTimeout(next, MS.gap); });
      return;
    }
    var ms = moments.play(item.kind, item.variant);
    if (!ms) {
      row([item.label, "", "", "", "", "Not played at this time of day"]);
      setTimeout(next, 0);
      return;
    }
    measure(ms, function (gaps) { report(item.label, gaps); setTimeout(next, MS.gap + 300); });
  }

  function finish() {
    status.textContent = "Done. These results stay here for 10 minutes, then the board goes back to normal.";
    if (window.history && window.history.replaceState) { window.history.replaceState(null, "", "/board"); }
    setTimeout(function () { moments.hold(false); }, MS.keep);
  }

  moments.hold(true);
  setTimeout(next, MS.settle);
})();
`;
