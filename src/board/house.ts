import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanSvg } from "./svgClean.js";

/**
 * The house drawing in the header, and where the moments sit on it (#231).
 *
 * A board shows the default house (src/board/assets/house-default.svg), none,
 * or a family's own drawing from their Drive (the settings Sheet's "House
 * file"). Every drawing goes through cleanSvg first. The moments find their
 * places from markers in the drawing itself: `<g id="spot-chimney-top"
 * data-spot="x y"/>` and so on, and `data-pivot` on the horse's head and tail.
 * A moment whose spot isn't marked doesn't play on that drawing.
 *
 * docs/house-drawing.md says what a drawing needs.
 */

/** The header's fixed frame for the drawing, in CSS px. The drawing sits at its bottom left. */
export const HOUSE_FRAME = { width: 420, height: 224 } as const;

/** Each spot's marker ID in the drawing. */
export const SPOT_IDS = {
  /** The top of the central chimney, at its middle: where smoke rises from. */
  chimneyTop: "spot-chimney-top",
  /** The top right corner of the left-hand stack: where the bunting and balloons are tied. */
  leftGable: "spot-left-gable",
  /** The top of the right-hand stack: where the robin lands. */
  rightGable: "spot-right-gable",
  /** A point on the ridge: where the owl sits. */
  ridge: "spot-ridge",
  /** The ground in front of the house: where the Christmas tree stands. */
  courtyard: "spot-courtyard",
  /** The front ground line: the rabbit's path. */
  ground: "spot-ground",
} as const;
export type SpotName = keyof typeof SPOT_IDS;
export type Point = readonly [number, number];

export interface HouseLook {
  /** The cleaned drawing, sized for the frame, ready to put inline. */
  svg: string;
  /** The drawing's own size, in its SVG units. */
  box: { width: number; height: number };
  /** CSS px per SVG unit. */
  scale: number;
  /** The space above the drawing in the frame, in CSS px. */
  headroom: number;
  spots: Partial<Record<SpotName, Point>>;
  /** Where the horse's head and tail turn, when the drawing has a horse. */
  horse: { head: Point; tail: Point } | null;
}

/** Every element's attributes, from cleanSvg's output (which writes them as ` name="value"`). */
function elements(svg: string): { name: string; attrs: Map<string, string> }[] {
  return [...svg.matchAll(/<([a-z]+)((?: [\w:-]+="[^"]*")*)\/?>/g)].map((m) => ({
    name: m[1]!,
    attrs: new Map([...m[2]!.matchAll(/ ([\w:-]+)="([^"]*)"/g)].map((a) => [a[1]!, a[2]!] as [string, string])),
  }));
}

function point(value: string | undefined, box: { width: number; height: number }, minX: number, minY: number): Point | null {
  const nums = value?.trim().split(/[\s,]+/).map(Number);
  if (!nums || nums.length !== 2 || nums.some((n) => !Number.isFinite(n))) return null;
  const [x, y] = nums as [number, number];
  if (x < minX || x > minX + box.width || y < minY || y > minY + box.height) return null;
  return [x - minX, y - minY];
}

/** A drawing that has already been through cleanSvg, measured and sized for the frame. */
export function houseLook(cleaned: string): HouseLook {
  const all = elements(cleaned);
  const root = all[0]!;
  const [minX, minY, width, height] = root.attrs.get("viewBox")!.trim().split(/[\s,]+/).map(Number) as [number, number, number, number];
  const box = { width, height };
  // As big as fits, by width or by height.
  const scale = Math.min(HOUSE_FRAME.width / width, HOUSE_FRAME.height / height);
  const r = (v: number) => Math.round(v * 10) / 10;

  const byId = new Map(all.filter((e) => e.attrs.has("id")).map((e) => [e.attrs.get("id")!, e.attrs]));
  const spots: HouseLook["spots"] = {};
  for (const [name, id] of Object.entries(SPOT_IDS) as [SpotName, string][]) {
    const p = point(byId.get(id)?.get("data-spot"), box, minX, minY);
    if (p) spots[name] = p;
  }
  // Pivots stay in the drawing's own units: CSS's transform-box: view-box measures from its 0 0.
  const pivot = (id: string): Point | null => {
    const p = point(byId.get(id)?.get("data-pivot"), box, minX, minY);
    return p && [p[0] + minX, p[1] + minY];
  };
  const head = pivot("horse-head");
  const tail = pivot("horse-tail");

  // The root gets the frame's size and the page's own class and label; the
  // markers' coordinates are shifted when the viewBox doesn't start at 0 0.
  const attrs = [...root.attrs].filter(([k]) => k !== "width" && k !== "height" && k !== "xmlns");
  const open = `<svg xmlns="http://www.w3.org/2000/svg" class="house-svg"${attrs.map(([k, v]) => ` ${k}="${v}"`).join("")} width="${r(width * scale)}" height="${r(height * scale)}" role="img" aria-label="Line drawing of the house">`;
  const svg = cleaned.replace(/^<svg(?: [\w:-]+="[^"]*")*>/, open);

  return {
    svg,
    box,
    scale,
    headroom: HOUSE_FRAME.height - height * scale,
    spots,
    horse: head && tail && byId.has("horse-body") ? { head, tail } : null,
  };
}

/** A point in the drawing (SVG units from its top left) as CSS px from the frame's top left, to one decimal. */
export function inFrame(look: HouseLook, x: number, y: number): { left: number; top: number } {
  const r = (v: number) => Math.round(v * 10) / 10;
  return { left: r(x * look.scale), top: r(look.headroom + y * look.scale) };
}

/** The board's own house: generic line art, every spot marked, no horse. Read once at start-up. */
export const DEFAULT_HOUSE: HouseLook = houseLook(cleanSvg(readFileSync(join(import.meta.dirname, "assets", "house-default.svg"), "utf8")));
