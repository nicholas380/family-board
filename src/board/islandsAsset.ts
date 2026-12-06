import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { errorKind, type Logger } from "../log.js";

/**
 * The built islands bundle (npm run build:islands), read once at start-up.
 * dist/board/islands.json names the file. If it isn't there (tests, or a dev
 * run without the build), the board simply has no islands: every page still
 * works with its plain forms.
 */

export interface IslandsAsset {
  /** "islands.<hash>.js": the content hash makes it safe to cache for good. */
  file: string;
  code: string;
}

/**
 * The bundle must stay at or under this, gzipped (checked by
 * test/islandsBuild.test.ts). 20 KB when approved on 24 Nov 2026; raised to
 * 40 KB on 29 Nov 2026 after /board/screen's speed check on the Elo: the
 * script starts in about 7 ms of a 320 ms page load (8 cores, Chrome 138).
 */
export const ISLANDS_BUDGET_KB = 40;

export const ISLANDS_FILE = /^islands\.[0-9a-f]{10}\.js$/;
const Manifest = z.object({ file: z.string().regex(ISLANDS_FILE) });

export function loadIslands(log: Logger, dir = resolve("dist/board")): IslandsAsset | null {
  try {
    const { file } = Manifest.parse(JSON.parse(readFileSync(join(dir, "islands.json"), "utf8")));
    return { file, code: readFileSync(join(dir, file), "utf8") };
  } catch (err) {
    log.warn("board.islands_unavailable", { error: errorKind(err) });
    return null;
  }
}
