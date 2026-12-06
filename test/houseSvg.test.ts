import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_HOUSE, HOUSE_FRAME, houseLook, inFrame, SPOT_IDS } from "../src/board/house.js";
import { NIGHT_SHADE, PALETTES } from "../src/board/settings.js";
import { cleanSvg, HOUSE_FILE_MAX_BYTES, SvgRejected } from "../src/board/svgClean.js";
import { BOARD_CSS, HEADER, lookCss, paletteCss } from "../src/board/view.js";
import { HORSE_HOUSE, HORSE_HOUSE_SVG } from "./houseFixture.js";

/** The house drawings in the header (#40, #231), the cleaner a personalised one goes through, and the header's palettes. */

const DEFAULT_FILE = readFileSync(join(import.meta.dirname, "..", "src", "board", "assets", "house-default.svg"), "utf8");
const rejects = (svg: string) => {
  try {
    cleanSvg(svg);
  } catch (err) {
    return err instanceof SvgRejected ? err.reason : "threw something else";
  }
  return null;
};
const SHAPE = '<path d="M0 0L10 10"/>';
const wrap = (inner: string, attrs = 'viewBox="0 0 100 50"') => `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${inner}</svg>`;

describe("the default house", () => {
  it("is small, flat and one colour: no gradients, patterns, images or fixed colours", () => {
    expect(Buffer.byteLength(DEFAULT_FILE)).toBeLessThan(10 * 1024);
    expect(DEFAULT_FILE).not.toMatch(/gradient|<pattern|<image|<filter|url\(/i);
    expect(DEFAULT_FILE.replace(/<!--[\s\S]*?-->/g, "")).not.toMatch(/#[0-9a-f]{3,6}\b|rgb\(/i);
    expect(DEFAULT_FILE).toContain('stroke="currentColor"');
  });

  it("marks every moment's spot, and has no horse", () => {
    expect(Object.keys(DEFAULT_HOUSE.spots).sort()).toEqual(Object.keys(SPOT_IDS).sort());
    expect(DEFAULT_HOUSE.horse).toBeNull();
  });

  it("goes through the same cleaner as a family's drawing, and keeps every line", () => {
    expect(DEFAULT_HOUSE.svg).not.toContain("<!--");
    expect(DEFAULT_HOUSE.svg.match(/<path /g)).toHaveLength(DEFAULT_FILE.match(/<path /g)!.length);
  });

  it("fills the frame's width, sitting at its bottom", () => {
    expect(DEFAULT_HOUSE.svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" class="house-svg" [^>]*width="420" height="200\.2" role="img" aria-label="Line drawing of the house">/);
    expect(inFrame(DEFAULT_HOUSE, 0, DEFAULT_HOUSE.box.height).top).toBe(HOUSE_FRAME.height);
  });
});

describe("a personalised house", () => {
  it("finds the spots and the horse's pivots in the drawing", () => {
    expect(HORSE_HOUSE.spots.chimneyTop).toEqual([95, 4]);
    expect(HORSE_HOUSE.horse).toEqual({ head: [170, 80], tail: [150, 82] });
    expect(HORSE_HOUSE.svg).toContain('<g id="horse-head" data-pivot="170 80">');
  });

  it("fits a tall drawing by its height, so it never spills out of the frame", () => {
    const tall = houseLook(cleanSvg(wrap(SHAPE, 'viewBox="0 0 100 200"')));
    expect(tall.scale).toBeCloseTo(HOUSE_FRAME.height / 200);
    expect(tall.svg).toMatch(/width="112" height="224"/);
  });

  it("ignores a spot outside the drawing, or one that isn't two numbers", () => {
    const look = houseLook(cleanSvg(wrap(`${SHAPE}<g id="spot-ridge" data-spot="500 10"/><g id="spot-ground" data-spot="oops"/><g id="spot-chimney-top" data-spot="10 5"/>`)));
    expect(look.spots).toEqual({ chimneyTop: [10, 5] });
  });

  it("needs the horse's body, head and tail, with pivots, to have a horse", () => {
    const noTail = HORSE_HOUSE_SVG.replace(/<g id="horse-tail"[^>]*>/, '<g id="horse-tail">');
    expect(houseLook(cleanSvg(noTail)).horse).toBeNull();
  });
});

describe("the cleaner (#231)", () => {
  const cleaned = (inner: string) => cleanSvg(wrap(SHAPE + inner));

  it("keeps the drawing: shapes, groups, stroke settings, spots and pivots", () => {
    const out = cleanSvg(HORSE_HOUSE_SVG);
    for (const kept of ['<g id="house">', 'stroke-width="1.1"', 'data-spot="95 4"', 'data-pivot="150 82"', '<path d="M150 82L146 90"/>']) expect(out).toContain(kept);
    expect(out).not.toContain("<?xml");
    expect(out).not.toContain("<!--");
  });

  it.each([
    ["<script>", "<script>alert(1)</script>", /script|alert/],
    ["<style>", "<style>.house{display:none}</style>", /style|display/],
    ["<foreignObject>", '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">hi</div></foreignObject>', /foreignObject|<div|hi/],
    ["<image>", '<image href="https://example.com/x.png"/>', /image|example/],
    ["<use>", '<use href="#house"/>', /<use/],
    ["<a>", '<a href="javascript:alert(1)"><path d="M1 1L2 2"/></a>', /<a|javascript|M1 1/],
    ["on* attributes", '<path d="M1 1L2 2" onclick="alert(1)" onload="alert(2)"/>', /onclick|onload|alert/],
    ["href and xlink:href", '<g href="#x" xlink:href="javascript:alert(1)"><path d="M1 1L2 2"/></g>', /href|javascript/],
    ["url(...) values", '<path d="M1 1L2 2" fill="url(#g)" stroke="url(https://example.com)"/>', /url\(/],
    ["style attributes", '<path d="M1 1L2 2" style="fill:red"/>', /style|red/],
    ["ids that could clash with the page's", '<g id="fb-clock"><path d="M1 1L2 2"/></g>', /fb-clock/],
    ["classes", '<path d="M1 1L2 2" class="att-red"/>', /class=|att-red/],
  ])("removes %s", (_name, inner, gone) => {
    const out = cleaned(inner);
    expect(out).not.toMatch(gone);
    expect(out.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
  });

  it("makes every colour follow the header: currentColor, or none", () => {
    const out = cleaned('<path d="M1 1L2 2" fill="#ff0000" stroke="rgb(1,2,3)"/><path d="M3 3L4 4" fill="none"/>');
    expect(out).toContain('<path d="M1 1L2 2" fill="currentColor" stroke="currentColor"/>');
    expect(out).toContain('<path d="M3 3L4 4" fill="none"/>');
  });

  it("escapes every value again, so nothing can close a tag or start one", () => {
    const out = cleanSvg(wrap(`${SHAPE}<path d="M1 1L2 2" transform="translate(1 2)&quot; onload=&quot;x"/>`));
    expect(out).not.toMatch(/onload/);
  });

  it("drops a transform that names anything but a transform function", () => {
    expect(cleaned('<g transform="translate(1 2) rotate(5)"><path d="M1 1L2 2"/></g>')).toContain('transform="translate(1 2) rotate(5)"');
    expect(cleaned('<g transform="url(x)"><path d="M1 1L2 2"/></g>')).not.toContain("transform");
  });

  it("rejects what can't be a line drawing", () => {
    expect(rejects("x".repeat(HOUSE_FILE_MAX_BYTES + 1))).toBe("too-big");
    expect(rejects("<html><body>hi</body></html>")).toBe("not-svg");
    expect(rejects(`<svg xmlns="http://www.w3.org/2000/svg">${SHAPE}</svg>`)).toBe("not-svg");
    expect(rejects(wrap(SHAPE) + wrap(SHAPE))).toBe("not-svg");
    expect(rejects(`<!DOCTYPE svg [<!ENTITY x "y">]>${wrap(SHAPE)}`)).toBe("unreadable");
    expect(rejects(wrap(`<![CDATA[${SHAPE}]]>`))).toBe("unreadable");
    expect(rejects(wrap(`<path d="&custom;"/>`))).toBe("unreadable");
    expect(rejects(wrap("<g><path d='M0 0'/>"))).toBe("unreadable");
    expect(rejects(wrap("<script>x</script>"))).toBe("no-shapes");
    expect(rejects(wrap(SHAPE))).toBeNull();
  });
});

/** WCAG relative luminance and contrast. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};
/** The night band: the base under a black wash of the given opacity. */
const shade = (hex: string, alpha: number) =>
  "#" + [1, 3, 5].map((i) => Math.round(parseInt(hex.slice(i, i + 2), 16) * (1 - alpha)).toString(16).padStart(2, "0")).join("");

describe("header colours", () => {
  it("starts from Alex's green, set once as a CSS variable, and the old green is gone", () => {
    expect(HEADER.green).toBe("#314836");
    expect(BOARD_CSS).toContain("--header-green: #314836;");
    expect(BOARD_CSS.match(/#314836/gi)).toHaveLength(1);
    expect(BOARD_CSS).not.toMatch(/#2F4136/i);
    expect(BOARD_CSS).toMatch(/\.band \{[^}]*background: var\(--header-green\)/);
  });

  it("darkens the same variable at night rather than using a second colour", () => {
    expect(BOARD_CSS).toMatch(/\.night \.band \{ background: linear-gradient\(rgba\(0, 0, 0, 0\.7\), rgba\(0, 0, 0, 0\.7\)\), var\(--header-green\); \}/);
  });

  for (const [name, p] of Object.entries(PALETTES)) {
    for (const [mode, bg] of [
      ["day", p.base],
      ["night", shade(p.base, NIGHT_SHADE)],
    ] as const) {
      it(`keeps ${name}'s accent and text at least 4.5:1 by ${mode}`, () => {
        expect(contrast(p.accent, bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(p.text, bg)).toBeGreaterThanOrEqual(4.5);
      });
    }
  }

  it("keeps the flat gold, not the brand gold, which is too faint on the green for small things", () => {
    expect(HEADER.gold).toBe("#D2BC83");
    expect(contrast("#bf9f4c", HEADER.green)).toBeLessThan(4.5);
  });

  it("sets a board's palette as the header's variables, for the board and the screensaver", () => {
    expect(paletteCss("navy")).toContain("body.board, body.saver { --header-green: #1F3A5F; --header-gold: #E3C98A; --header-text: #F4EFE2; }");
    expect(lookCss({ palette: "plum", house: null })).not.toContain(".house");
    expect(lookCss({ palette: "green", house: HORSE_HOUSE })).toContain(".house #horse-head { transform-box: view-box; transform-origin: 170px 80px; }");
  });
});
