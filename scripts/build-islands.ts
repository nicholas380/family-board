import { createHash } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

/**
 * Builds the wall board's Preact islands (src/board/islands/) with esbuild
 * into one minified file, dist/board/islands.<hash>.js, plus
 * dist/board/islands.json naming it for the server.
 *
 * Measured Elo browser: Fully Kiosk Browser on Android WebView 138
 * (Chrome/138.0.7204.169, Android 8.1, seen on /board/screen on 28 Nov 2026).
 * The WebView is the Chrome app, updated by hand from 101; 138 is the last
 * Chrome for Android 8, so that's the floor. Move TARGET only after
 * /board/screen on the Elo shows a different version, and update the line
 * above to match (a test checks they agree).
 *
 * No polyfills are added. Add one only if a test shows it's needed.
 */

export const TARGET = "chrome138";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
export const ENTRY = join(ROOT, "src/board/islands/main.tsx");
export const OUT_DIR = join(ROOT, "dist/board");
export const MANIFEST = "islands.json";

export interface IslandsBuild {
  /** The served file name, e.g. "islands.0123456789.js". */
  file: string;
  code: string;
  gzipBytes: number;
}

/** Bundles the islands. Writes them only if `outDir` is given. */
export async function buildIslands(outDir?: string): Promise<IslandsBuild> {
  const bundled = await build({
    entryPoints: [ENTRY],
    bundle: true,
    format: "iife",
    target: [TARGET],
    platform: "browser",
    jsx: "automatic",
    jsxImportSource: "preact",
    define: { "process.env.NODE_ENV": '"production"' },
    minify: true,
    write: false,
    legalComments: "none",
    logLevel: "silent",
  });
  const code = bundled.outputFiles[0]!.text;
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 10);
  const file = `islands.${hash}.js`;

  if (outDir) {
    await mkdir(outDir, { recursive: true });
    for (const old of await readdir(outDir)) {
      if (/^islands\.[0-9a-f]{10}\.js$/.test(old)) await rm(join(outDir, old));
    }
    await writeFile(join(outDir, file), code);
    await writeFile(join(outDir, MANIFEST), JSON.stringify({ file }) + "\n");
  }
  return { file, code, gzipBytes: gzipSync(code).length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await buildIslands(OUT_DIR);
  console.log(`Built dist/board/${result.file} (${(result.gzipBytes / 1024).toFixed(1)} KB gzipped)`);
}
