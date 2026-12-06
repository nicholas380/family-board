/**
 * Runs the real voice extractor on a phrase and prints what it would add.
 *
 *   ANTHROPIC_API_KEY=... npm run try-capture -- [--rules <file>] [--board <items.json>] "dry cleaning" ["another phrase" ...]
 *
 * Each call uses the live Claude API. Output stays on this terminal (nothing
 * goes to the logger). Without --rules the family's rules Doc is NOT used, so
 * project choice is Claude's own. A rules file holds family details: keep it
 * out of git (the .local/ folder is ignored).
 *
 * --board runs it as the wall board does (#80): the phrase may change one
 * of the listed items. The file is a JSON list of made-up items, e.g.
 *   [{ "ref": "E1", "kind": "event", "title": "Hockey match", "date": "2026-11-28", "time": "10:00" }]
 * The output shows each change Claude heard (before the code's checks).
 */
import { readFileSync } from "node:fs";
import { loadConfig } from "../config.js";
import { anthropicCreateMessage, ClaudeExtractor } from "../integrations/claude.js";
import type { ListedItem } from "../integrations/types.js";
import { formatCapture } from "./try-capture-format.js";

const args = process.argv.slice(2);
let rulesFile: string | null = null;
const i = args.indexOf("--rules");
if (i >= 0) {
  rulesFile = args[i + 1] ?? null;
  args.splice(i, 2);
}
let boardFile: string | null = null;
const b = args.indexOf("--board");
if (b >= 0) {
  boardFile = args[b + 1] ?? null;
  args.splice(b, 2);
}
const key = process.env.ANTHROPIC_API_KEY?.trim();
if (args.length === 0 || !key || (i >= 0 && !rulesFile) || (b >= 0 && !boardFile)) {
  console.error('Usage: ANTHROPIC_API_KEY=... npm run try-capture -- [--rules <file>] [--board <items.json>] "<phrase>" ...');
  process.exit(1);
}

const candidates = boardFile ? (JSON.parse(readFileSync(boardFile, "utf8")) as ListedItem[]) : undefined;

const config = loadConfig({ ...process.env, ANTHROPIC_API_KEY: key });
const rulesText = rulesFile ? readFileSync(rulesFile, "utf8") : "";
const extractor = new ClaudeExtractor({
  createMessage: anthropicCreateMessage(key),
  rules: { read: async () => ({ text: rulesText, fromFallback: false, fetchedAt: null }) },
  model: config.CLAUDE_MODEL,
  timeoutMs: config.CLAUDE_TIMEOUT_MS,
  timeZone: config.TIMEZONE,
  log: { info() {}, warn() {}, error() {} },
});

console.log(`Model ${config.CLAUDE_MODEL}; rules: ${rulesFile ?? "none (no rules Doc)"}${boardFile ? `; board items: ${candidates!.length}` : ""}`);
for (const phrase of args) {
  try {
    console.log(formatCapture(phrase, await extractor.extract(
      candidates ? { text: phrase, from: "Kitchen", source: "board", candidates } : { text: phrase, from: "Sam", source: "siri" },
    )));
  } catch (err) {
    console.log(`"${phrase}"\n  failed: ${err instanceof Error ? err.message : "unknown error"}`);
  }
}
