import type { ExtractedTask } from "../domain/types.js";

/**
 * What capture can tell from the words alone, without Claude. The words are
 * untrusted: they're only matched against fixed patterns, never followed.
 */

/**
 * Words that say how to add something but not what: "add", "please add" and
 * "remind us to" on their own are all filler. Words that can also be the
 * thing itself ("book", "get") aren't here, so "add book" still counts.
 */
const FILLER = new Set([
  "a", "add", "an", "and", "can", "could", "don't", "dont", "er", "erm", "forget", "i", "in", "it", "me",
  "need", "on", "please", "put", "remember", "remind", "some", "that", "the", "this", "to", "uh", "um", "us",
  "we", "you",
]);

/**
 * True when nothing in the words says what to add: "add", "please add",
 * "remind us to". This is usually dictation or Alexa cutting off after the
 * first word, and saving it would only make an unhelpful "Sort out: Add".
 */
export function heardTooLittle(text: string): boolean {
  const words = text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  return words.every((w) => FILLER.has(w));
}

export function tooLittleReply(text: string): string {
  const heard = text.trim().replace(/[^\p{L}\p{N}' ]/gu, "").slice(0, 40).trim();
  return heard ? `I only heard '${heard}'. Please say it all again.` : "I didn't catch that. Please say it all again.";
}

/**
 * "steaks to the shopping list", "add milk and eggs to shopping": a request
 * that names the Shopping list and nothing else. Used only when Claude didn't
 * answer, so a slow Claude doesn't turn "steaks" into "Sort out: steaks…".
 */
const PLAIN_SHOPPING =
  /^(?:(?:please|can you|could you)\s+)?(?:(?:add|put|buy|get)\s+)?(.+?)\s+(?:to|on|onto|in)\s+(?:the\s+|our\s+)?shopping(?:\s+list)?$/i;
const MAX_ITEM_CHARS = 60;
const MAX_ITEM_WORDS = 6;

/** The Shopping item in a plain shopping request, or null if it isn't one. */
export function plainShoppingItem(text: string): ExtractedTask | null {
  const match = PLAIN_SHOPPING.exec(text.trim().replace(/[.!?]+$/, "").trim());
  const item = match?.[1]?.replace(/^some\s+/i, "").trim();
  if (!item || item.length > MAX_ITEM_CHARS || item.split(/\s+/).length > MAX_ITEM_WORDS) return null;
  if (heardTooLittle(item)) return null;
  return {
    title: item.charAt(0).toUpperCase() + item.slice(1),
    dueDate: null,
    project: "Shopping",
    about: null,
    assignee: null,
    notes: "",
    inferred: false,
    assumed: null,
    rule: null,
    forEvent: null,
  };
}
