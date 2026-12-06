/**
 * Cleans a house drawing (#231) before it goes into a page.
 *
 * A personalised house is an SVG from the family's Drive, put inline in the
 * header so the header's colour reaches inside it. Inline SVG can carry script
 * (`<script>`, `onload=`, `href="javascript:…"`, `<foreignObject>` with HTML),
 * so the file is parsed and rebuilt from an allowlist: a few shape elements
 * and the attributes that draw them, with every value escaped again. Anything
 * else is dropped with its contents. Colours become `currentColor` (or stay
 * `none`), so the drawing always follows the header's palette.
 *
 * This is a strict parser for the small subset of XML a line drawing needs,
 * not a general one: a DOCTYPE, CDATA or an unknown entity rejects the file
 * outright rather than being guessed at.
 */

/** The most a house file may be, in bytes. Ours is about 5.5 KB. */
export const HOUSE_FILE_MAX_BYTES = 100 * 1024;

const ELEMENTS = new Set(["svg", "g", "path", "circle", "ellipse", "line", "polyline", "polygon", "rect"]);
const SHAPES = new Set(["path", "circle", "ellipse", "line", "polyline", "polygon", "rect"]);

/** Attributes kept, each with a check on its value. */
const NUMBER = /^-?(\d+\.?\d*|\.\d+)(e-?\d+)?(px)?$/i;
const NUMBERS = /^[-\d.,\se]*$/i;
/**
 * The only IDs kept: the groups the moments move and the spot markers. Any
 * other ID could clash with the page's own (fb-clock, fb-house).
 */
const ID = /^(house|roof-ridge|chimney|ground|horse-body|horse-head|horse-tail|spot-[a-z-]{1,40})$/;
const ATTRIBUTES: Record<string, RegExp> = {
  viewBox: NUMBERS,
  width: NUMBER,
  height: NUMBER,
  id: ID,
  d: /^[MmLlHhVvCcSsQqTtAaZz\d\s.,eE-]*$/,
  points: NUMBERS,
  x: NUMBER,
  y: NUMBER,
  x1: NUMBER,
  y1: NUMBER,
  x2: NUMBER,
  y2: NUMBER,
  cx: NUMBER,
  cy: NUMBER,
  r: NUMBER,
  rx: NUMBER,
  ry: NUMBER,
  transform: /^[a-zA-Z(),\d\s.e-]*$/,
  fill: /^.*$/,
  stroke: /^.*$/,
  "stroke-width": NUMBER,
  "stroke-linecap": /^(butt|round|square)$/,
  "stroke-linejoin": /^(miter|round|bevel)$/,
  opacity: NUMBER,
  "data-spot": NUMBERS,
  "data-pivot": NUMBERS,
};
/** Transform functions allowed: nothing that could name a resource. */
const TRANSFORM_FN = /^(matrix|translate|scale|rotate|skewX|skewY)$/;

export class SvgRejected extends Error {
  constructor(readonly reason: "not-svg" | "too-big" | "unreadable" | "no-shapes") {
    super(`House drawing rejected: ${reason}`);
  }
}

type Node = { name: string; attrs: [string, string][]; children: Node[] };

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi, (whole, ent: string) => {
    if (ent[0] === "#") {
      const code = ent[1] === "x" || ent[1] === "X" ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      if (!Number.isFinite(code) || code > 0x10ffff) throw new SvgRejected("unreadable");
      return String.fromCodePoint(code);
    }
    const known = ENTITIES[ent.toLowerCase()];
    if (known === undefined || !whole.endsWith(";")) throw new SvgRejected("unreadable");
    return known;
  });
}

const escapeAttr = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Parses the file into elements, dropping comments, text and the XML declaration. */
function parse(text: string): Node {
  const root: Node = { name: "#root", attrs: [], children: [] };
  const stack: Node[] = [root];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    i = lt;
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end < 0) throw new SvgRejected("unreadable");
      i = end + 3;
    } else if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      if (end < 0) throw new SvgRejected("unreadable");
      i = end + 2;
    } else if (text.startsWith("<!", i)) {
      // DOCTYPE (and with it, custom entities) or CDATA: not in a line drawing.
      throw new SvgRejected("unreadable");
    } else if (text.startsWith("</", i)) {
      const m = /^<\/\s*([A-Za-z][\w:.-]*)\s*>/.exec(text.slice(i, i + 200));
      if (!m) throw new SvgRejected("unreadable");
      const open = stack.pop();
      if (!open || open.name !== m[1] || stack.length === 0) throw new SvgRejected("unreadable");
      i += m[0].length;
    } else {
      const m = /^<([A-Za-z][\w:.-]*)/.exec(text.slice(i, i + 200));
      if (!m) throw new SvgRejected("unreadable");
      i += m[0].length;
      const node: Node = { name: m[1]!, attrs: [], children: [] };
      // Attributes, then > or />.
      for (;;) {
        const ws = /^\s*/.exec(text.slice(i, i + 1000))![0];
        i += ws.length;
        if (text.startsWith("/>", i)) {
          i += 2;
          stack[stack.length - 1]!.children.push(node);
          break;
        }
        if (text[i] === ">") {
          i += 1;
          stack[stack.length - 1]!.children.push(node);
          stack.push(node);
          break;
        }
        const a = /^([A-Za-z_][\w:.-]*)\s*=\s*("([^"<]*)"|'([^'<]*)')/.exec(text.slice(i, i + HOUSE_FILE_MAX_BYTES));
        if (!a) throw new SvgRejected("unreadable");
        node.attrs.push([a[1]!, decode(a[3] ?? a[4] ?? "")]);
        i += a[0].length;
      }
    }
  }
  if (stack.length !== 1) throw new SvgRejected("unreadable");
  return root;
}

function cleanColour(value: string): string {
  const v = value.trim();
  return v === "none" ? "none" : "currentColor";
}

function cleanTransform(value: string): string | null {
  const fns = [...value.matchAll(/([A-Za-z]+)\s*\(/g)].map((m) => m[1]!);
  return fns.every((f) => TRANSFORM_FN.test(f)) ? value.trim() : null;
}

function cleanAttrs(node: Node): [string, string][] {
  const out: [string, string][] = [];
  for (const [name, raw] of node.attrs) {
    const check = ATTRIBUTES[name];
    if (!check) continue; // on*, href, xlink:*, style, xmlns:* and anything else
    const value = raw.trim();
    if (/url\s*\(|javascript:|expression\s*\(/i.test(value)) continue;
    if (!check.test(value)) continue;
    if (name === "fill" || name === "stroke") out.push([name, cleanColour(value)]);
    else if (name === "transform") {
      const t = cleanTransform(value);
      if (t !== null) out.push([name, t]);
    } else out.push([name, value]);
  }
  return out;
}

function serialise(node: Node, counts: { shapes: number }): string {
  if (!ELEMENTS.has(node.name)) return "";
  if (SHAPES.has(node.name)) counts.shapes++;
  const attrs = cleanAttrs(node);
  if (node.name === "svg") attrs.unshift(["xmlns", "http://www.w3.org/2000/svg"]);
  const open = `<${node.name}${attrs.map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join("")}`;
  const inner = node.children.map((c) => serialise(c, counts)).join("");
  return inner ? `${open}>${inner}</${node.name}>` : node.name === "svg" || node.name === "g" ? `${open}></${node.name}>` : `${open}/>`;
}

/**
 * The drawing, rebuilt from the allowlist, as one `<svg>` element with a
 * viewBox. Throws SvgRejected if it's too big, isn't an SVG, can't be read
 * safely, or has nothing left to draw.
 */
export function cleanSvg(text: string): string {
  if (Buffer.byteLength(text, "utf8") > HOUSE_FILE_MAX_BYTES) throw new SvgRejected("too-big");
  const root = parse(text.replace(/^﻿/, ""));
  const svgs = root.children.filter((c) => c.name === "svg");
  if (svgs.length !== 1 || root.children.length !== 1) throw new SvgRejected("not-svg");
  const svg = svgs[0]!;
  const viewBox = svg.attrs.find(([k]) => k === "viewBox")?.[1];
  const box = viewBox?.trim().split(/[\s,]+/).map(Number);
  if (!box || box.length !== 4 || box.some((v) => !Number.isFinite(v)) || box[2]! <= 0 || box[3]! <= 0) throw new SvgRejected("not-svg");
  const counts = { shapes: 0 };
  const out = serialise(svg, counts);
  if (counts.shapes === 0) throw new SvgRejected("no-shapes");
  return out;
}
