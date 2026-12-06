/**
 * Repairs "mojibake": UTF-8 text that was decoded as Latin-1 or
 * Windows-1252 somewhere along the way, so "Santa’s" shows as "Santaâ€™s"
 * (Windows-1252) or "Santaâ" plus two invisible control characters
 * (Latin-1, where the bytes 0x80 to 0x9F become C1 controls U+0080 to
 * U+009F).
 *
 * Only a run that is a whole, valid UTF-8 sequence once turned back into
 * bytes is changed, and only if it starts with one of the lead characters
 * these garblings produce (Â, Ã, â, ð). Everything else, including correct
 * accented text like "pâté" or "Café", is left exactly as it is, so a title
 * that mixes correct and garbled text keeps its correct part.
 */

/** Windows-1252's characters for the bytes 0x80 to 0x9F (0x81, 0x8D, 0x8F, 0x90 and 0x9D have none). */
const CP1252: ReadonlyMap<string, number> = new Map([
  ["€", 0x80], ["‚", 0x82], ["ƒ", 0x83], ["„", 0x84], ["…", 0x85], ["†", 0x86], ["‡", 0x87],
  ["ˆ", 0x88], ["‰", 0x89], ["Š", 0x8a], ["‹", 0x8b], ["Œ", 0x8c], ["Ž", 0x8e],
  ["‘", 0x91], ["’", 0x92], ["“", 0x93], ["”", 0x94], ["•", 0x95], ["–", 0x96], ["—", 0x97],
  ["˜", 0x98], ["™", 0x99], ["š", 0x9a], ["›", 0x9b], ["œ", 0x9c], ["ž", 0x9e], ["Ÿ", 0x9f],
]);

/**
 * The UTF-8 lead bytes garbled text starts with, as characters, and how many
 * continuation bytes follow: Â and Ã (U+0080 to U+00FF: £, ©, é, ü …),
 * â (U+2000 to U+2FFF: ’ “ ” – — … € ™ …) and ð (emoji).
 */
const LEADS: ReadonlyMap<string, number> = new Map([["Â", 1], ["Ã", 1], ["â", 2], ["ð", 3]]);

/** The byte a character stood for, under Latin-1 or Windows-1252, or null. */
function byteOf(ch: string): number | null {
  const code = ch.codePointAt(0)!;
  if (code >= 0x80 && code <= 0xff) return code;
  return CP1252.get(ch) ?? null;
}

const isContinuation = (b: number | null): b is number => b !== null && b >= 0x80 && b <= 0xbf;

/** Control characters (C0, DEL, C1): never a good repair. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** The text with each garbled run repaired; unchanged if there are none. */
export function repairMojibake(text: string): string {
  const chars = Array.from(text);
  let out = "";
  let i = 0;
  while (i < chars.length) {
    const fixed = repairAt(chars, i);
    if (fixed) {
      out += fixed.text;
      i += fixed.length;
    } else {
      out += chars[i];
      i++;
    }
  }
  return out;
}

/** A repair for the run starting at chars[i], if there is one there. */
function repairAt(chars: string[], i: number): { text: string; length: number } | null {
  const continuations = LEADS.get(chars[i]!);
  if (continuations === undefined || i + continuations >= chars.length) return null;
  const bytes = [byteOf(chars[i]!)!];
  for (let k = 1; k <= continuations; k++) {
    const b = byteOf(chars[i + k]!);
    if (!isContinuation(b)) return null;
    bytes.push(b);
  }
  let decoded: string;
  try {
    decoded = utf8.decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
  if (decoded.includes("�") || CONTROL.test(decoded) || LEADS.has(decoded)) return null;
  return { text: decoded, length: continuations + 1 };
}

/** True if the text has a run `repairMojibake` would change. */
export function looksGarbled(text: string): boolean {
  return repairMojibake(text) !== text;
}
