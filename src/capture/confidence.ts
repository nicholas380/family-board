/**
 * Whether a new item needs a person to confirm it, so it goes on the board
 * as Proposed ("needs sorting") rather than straight on.
 *
 * Straight on:
 * - what the person or a trusted sender plainly asked for or stated, and
 * - a prep task that follows a lead time written in the rules Doc.
 * Proposed:
 * - anything from a sender who isn't on the trusted list,
 * - anything with a guess in it (Claude fills in `assumed`),
 * - anything else Claude added on its own judgement, including what the
 *   rules Doc says to check first (PTA events: the prompt has Claude mark
 *   those inferred, with no rule), and
 * - a prep task for an event that is itself Proposed.
 *
 * Changes to existing items (updates and cancellations from email or a
 * share) aren't covered here: see changes/engine.ts.
 */

import { CHECK_PREFIX, withCheckLine } from "../integrations/eventDescription.js";

export interface Confidence {
  inferred: boolean;
  /** What Claude had to guess, such as "6 read as 6pm". Null if nothing. */
  assumed?: string | null;
  /** For a prep task: the rules Doc lead time it follows. Null if none. */
  rule?: string | null;
}

export function needsConfirming(item: Confidence, options: { trustedSource: boolean } = { trustedSource: true }): boolean {
  if (!options.trustedSource) return true;
  if (item.assumed) return true;
  if (!item.inferred) return false;
  return !item.rule;
}

/** Adds "Assumed: …" to an item's notes, so whoever confirms it sees what was guessed. */
export function withAssumption(text: string, assumed: string | null | undefined): string {
  if (!assumed) return text;
  const line = `Assumed: ${assumed}`;
  return text ? `${line}\n${text}` : line;
}

/** The longest "Why check" line kept on an item. */
export const WHY_CHECK_MAX = 80;

/**
 * Why a Proposed item needs a check, in a few words, for the "Why check: …"
 * line on it. Only for a trusted sender's item Claude added itself with no
 * guess in it: a guess has its own "Assumed:" line, and an untrusted sender
 * has its own warning. The wording comes from the kind of reason (and the
 * lead-time rule Claude named for a prep task), never from the email.
 */
export function whyCheckFor(
  item: Confidence,
  kind: "task" | "event",
  options: { trustedSource: boolean } = { trustedSource: true },
): string | null {
  if (!options.trustedSource || item.assumed || !item.inferred) return null;
  const why =
    kind === "event"
      ? "The rules say this kind of event needs a check"
      : item.rule
        ? `Added as a prep task by the lead-time rules (${item.rule})`
        : "Added by Family Board on its own judgement";
  const one = why.replace(/\s+/g, " ").trim();
  return one.length <= WHY_CHECK_MAX ? one : `${one.slice(0, WHY_CHECK_MAX - 1).trimEnd()}…`;
}

/** Adds "Why check: …" to an event's details, in its place among the other paragraphs. */
export function withCheckReason(details: string, why: string | null): string {
  return why ? withCheckLine(details, why) : details;
}

/** Adds "Why check: …" to a task's notes, after the rest. */
export function withCheckReasonText(notes: string, why: string | null): string {
  return why ? [notes, `${CHECK_PREFIX}${why}`].filter(Boolean).join("\n") : notes;
}
