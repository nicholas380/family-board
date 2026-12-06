import { needsConfirming } from "../capture/confidence.js";
import type { CaptureExtraction } from "../domain/types.js";

/** One line per item, for `npm run try-capture`. Local output only. */
export function formatCapture(phrase: string, extraction: CaptureExtraction): string {
  const rows: string[] = [`"${phrase}"`];
  const row = (kind: string, title: string, project: string, due: string, item: { inferred: boolean; assumed?: string | null; rule?: string | null }) =>
    rows.push(
      `  ${kind} | ${title} | project: ${project} | due: ${due} | inferred: ${item.inferred} | assumed: ${item.assumed || "(none)"} | ${needsConfirming(item) ? "PROPOSED" : "straight on"}`,
    );
  for (const t of extraction.tasks) row("task", t.title, t.project, t.dueDate ?? "(none)", t);
  for (const e of extraction.events) row("event", e.title, "-", `${e.date}${e.startTime ? ` ${e.startTime}` : ""}`, e);
  for (const c of extraction.changes ?? []) {
    const fields = (["title", "date", "startTime", "endTime", "location", "details"] as const)
      .filter((f) => c[f] !== null)
      .map((f) => `${f}: ${c[f]}`);
    rows.push(`  change | refs: ${c.refs.join(", ") || "(none)"} | ${fields.join(" | ") || "(no fields)"} | reason: ${c.reason}`);
  }
  if (extraction.deleteAsked) rows.push("  delete asked (the board refuses it)");
  if (rows.length === 1) rows.push("  (no items)");
  return rows.join("\n");
}
