import { NOTE_MAX } from "../shared.js";

/** The note to send, trimmed, or null if it's empty or over the limit (the server checks the same). */
export function cleanNote(text: string): string | null {
  const trimmed = text.replace(/^\s+|\s+$/g, "");
  return trimmed && trimmed.length <= NOTE_MAX ? trimmed : null;
}

/** "480 left" under the note box. */
export function charactersLeft(text: string): string {
  const left = NOTE_MAX - text.length;
  return left === 1 ? "1 left" : left + " left";
}
