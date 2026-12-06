/**
 * Sends each extractor's real request (strict tool definitions, real prompts)
 * to the live API with made-up input, and fails if the API refuses any.
 *
 *   ANTHROPIC_API_KEY=... npm run check-claude-schemas [-- --model <id>]
 *
 * The count test (claudeLimits.test.ts) catches the limits we can count (#61);
 * the API has others, like the compiled-grammar size in #113, that only it can
 * judge. Run this before merging any change to a tool schema or a prompt.
 * One small call per request; the default model is the cheapest. The input is
 * made up, so the API's error message (which describes the schema) is printed.
 */
import Anthropic from "@anthropic-ai/sdk";
import { anthropicCreateMessage } from "../integrations/claudeShared.js";
import { sampleRequests } from "../integrations/sampleRequests.js";

const args = process.argv.slice(2);
const m = args.indexOf("--model");
const model = m >= 0 ? args[m + 1] : "claude-haiku-5-5";
const key = process.env.ANTHROPIC_API_KEY?.trim();
if (!key || !model) {
  console.error("Usage: ANTHROPIC_API_KEY=... npm run check-claude-schemas [-- --model <id>]");
  process.exit(1);
}

const send = anthropicCreateMessage(key);
let failed = 0;
for (const [name, build] of Object.entries(sampleRequests({ model }))) {
  const body = { ...build(), max_tokens: 1024 };
  const started = Date.now();
  try {
    const res = await send(body, AbortSignal.timeout(120_000));
    console.log(`ok    ${name} (${Date.now() - started} ms, stop: ${res.stop_reason})`);
  } catch (err) {
    failed++;
    if (err instanceof Anthropic.APIError) {
      const e = err.error as { error?: { type?: string; message?: string } } | undefined;
      console.log(`FAIL  ${name}: ${err.status} ${e?.error?.type ?? ""}: ${e?.error?.message ?? err.message} (${err.requestID ?? "no request id"})`);
    } else {
      console.log(`FAIL  ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
console.log(failed ? `${failed} refused (model ${model}).` : `All accepted (model ${model}).`);
process.exit(failed ? 1 : 0);
