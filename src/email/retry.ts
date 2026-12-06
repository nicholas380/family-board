import type { ProcessedState, ProcessedStore } from "../integrations/types.js";

/**
 * Lets the email job read a message again: takes it out of the "done" list
 * and clears its failure count, so the next hourly run picks it up as new
 * (if it's still within Gmail search's 7 days). Used by
 * `npm run email-retry`; see docs/email-job-setup.md.
 *
 * Retrying is safe: items already on the board are listed to Claude so it
 * doesn't propose them again, and anything with the same title and date is
 * skipped in code.
 */

/** Gmail message IDs: hex, as shown in the "Sort out" task's description. */
export const GMAIL_ID = /^[0-9a-f]{8,40}$/;

export function forgetMessages(state: ProcessedState, ids: string[]): { state: ProcessedState; forgotten: string[]; unknown: string[] } {
  const processed = { ...state.processed };
  const failures = { ...state.failures };
  const forgotten: string[] = [];
  const unknown: string[] = [];
  for (const id of ids) {
    if (id in processed || id in failures) {
      delete processed[id];
      delete failures[id];
      forgotten.push(id);
    } else {
      unknown.push(id);
    }
  }
  return { state: { processed, failures }, forgotten, unknown };
}

/** Applies forgetMessages with ifGenerationMatch, trying again if a run saved in between. */
export async function retryMessages(store: ProcessedStore, ids: string[], attempts = 5): Promise<{ forgotten: string[]; unknown: string[] }> {
  for (let i = 0; i < attempts; i++) {
    const { state, generation } = await store.load();
    const { state: next, forgotten, unknown } = forgetMessages(state, ids);
    if (forgotten.length === 0) return { forgotten, unknown };
    if ((await store.save(next, generation)) !== null) return { forgotten, unknown };
  }
  throw new Error("The email job's state kept changing; try again in a minute.");
}
