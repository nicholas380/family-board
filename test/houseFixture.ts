import { readFileSync } from "node:fs";
import { join } from "node:path";
import { houseLook } from "../src/board/house.js";
import { DEFAULT_SETTINGS, type BoardSettings } from "../src/board/settings.js";
import { cleanSvg } from "../src/board/svgClean.js";

/** A personalised house with a horse and every spot (test/fixtures/house-horse.svg), for the moments' tests. */
export const HORSE_HOUSE_SVG = readFileSync(join(import.meta.dirname, "fixtures", "house-horse.svg"), "utf8");
export const HORSE_HOUSE = houseLook(cleanSvg(HORSE_HOUSE_SVG));
export const HORSE_SETTINGS: BoardSettings = { ...DEFAULT_SETTINGS, house: HORSE_HOUSE };
