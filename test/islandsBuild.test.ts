import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { buildIslands, TARGET, type IslandsBuild } from "../scripts/build-islands.js";
import { BOARD_CHROME_FLOOR } from "../src/board/browser.js";
import { ISLANDS_BUDGET_KB } from "../src/board/islandsAsset.js";

/**
 * The islands bundle as the wall screen gets it: built for the Elo's
 * measured browser, and small. Builds it fresh (in memory), so these don't
 * depend on npm run build.
 */

/** The bundle must stay at or under this, gzipped. */
const BUDGET_BYTES = ISLANDS_BUDGET_KB * 1024;

let built: IslandsBuild;
beforeAll(async () => {
  built = await buildIslands();
}, 60_000);

describe("islands build target", () => {
  const source = readFileSync(new URL("../scripts/build-islands.ts", import.meta.url), "utf8");
  const targetVersion = Number(/^chrome(\d+)$/.exec(TARGET)?.[1]);

  it("targets the Elo's measured browser, Chrome 138", () => {
    expect(TARGET).toBe("chrome138");
    expect(targetVersion).toBe(BOARD_CHROME_FLOOR);
  });

  it("names the measured browser in a comment that agrees with the target", () => {
    // Moving the target means measuring the Elo again and saying so here.
    const measured = /Fully Kiosk Browser on Android WebView (\d+)\s+\*\s+\(Chrome\/(\d+)\./.exec(source);
    expect(measured, "measured-browser comment in scripts/build-islands.ts").not.toBeNull();
    expect(Number(measured![1])).toBe(targetVersion);
    expect(Number(measured![2])).toBe(targetVersion);
  });

  it("passes the target to esbuild, with no second compile step", () => {
    expect(source).toContain("target: [TARGET]");
    expect(source).not.toMatch(/@swc|babel/);
  });
});

describe("islands bundle", () => {
  it(`is ${BUDGET_BYTES / 1024} KB gzipped or less`, () => {
    expect(built.gzipBytes).toBeGreaterThan(0);
    expect(built.gzipBytes).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  it("is one classic script, named by its content", () => {
    expect(built.file).toMatch(/^islands\.[0-9a-f]{10}\.js$/);
    expect(built.code).not.toMatch(/\bimport\s*[{(*"']|\bexport\s*[{*]/);
  });
});
