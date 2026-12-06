import { z } from "zod";
import { boardValues, labelKey, type SettingsBundle } from "../board/settingsSheet.js";
import { HOUSE_FILE_MAX_BYTES } from "../board/svgClean.js";
import type { GetAccessToken } from "./google.js";
import { DocsApiError } from "./googleDocRules.js";

/**
 * Reads the family's settings Sheet (#231), its Trusted senders tab if it has
 * one (#237), and the house file it links to,
 * as one bundle of JSON text. GoogleDocRulesSource keeps the last good bundle
 * (in memory and in the state bucket) exactly as it does the rules Doc, so a
 * slow or unshared Sheet never resets the board's look.
 *
 * Read-only: the Sheets API with spreadsheets.readonly, and the one Drive file
 * with drive.readonly, which reaches only files shared with the service
 * account. A house file that's missing, unshared, too big or not an SVG is a
 * problem for the screen page, not a failure: the Sheet's other settings
 * still apply. Only a failure that may pass (a timeout, Google's 5xx, rate
 * limits) fails the whole read, so the last good bundle is kept meanwhile.
 */

const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const TIMEOUT_MS = 5000;

const ValuesSchema = z.object({
  valueRanges: z.array(z.object({ values: z.array(z.array(z.unknown())).optional() })).min(2).max(3),
});
const TabsSchema = z.object({ sheets: z.array(z.object({ properties: z.object({ title: z.string() }) })).default([]) });

/** The tab's own title if the Sheet has a Trusted senders tab (any capitals or spacing), else null. */
export function trustedSendersTab(titles: string[]): string | null {
  return titles.find((t) => labelKey(t) === "trustedsenders") ?? null;
}

/** A range on a tab whose title may have spaces or quotes: 'Trusted senders'!A1:B200. */
function tabRange(title: string, cells: string): string {
  return `'${title.replace(/'/g, "''")}'!${cells}`;
}
const FileSchema = z.object({ size: z.string().optional(), mimeType: z.string().optional() });

/** A Drive file ID from a link ("…/d/ID/…", "…?id=ID") or a bare ID; null if it's neither. */
export function driveFileId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim();
  const fromLink = /^https:\/\/(?:drive|docs)\.google\.com\/(?:.*\/d\/|.*[?&]id=)([A-Za-z0-9_-]{20,})/.exec(v);
  if (fromLink) return fromLink[1]!;
  return /^[A-Za-z0-9_-]{20,}$/.test(v) ? v : null;
}

export interface SettingsSheetReaderOptions {
  sheetId: string;
  /** spreadsheets.readonly. */
  getSheetsToken: GetAccessToken;
  /** drive.readonly, for the house file only. */
  getDriveToken: GetAccessToken;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Fetches the bundle as JSON text, for GoogleDocRulesSource's `fetchText`. */
export function settingsSheetReader(options: SettingsSheetReaderOptions): () => Promise<string> {
  const doFetch = options.fetch ?? fetch;
  const timeout = () => AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);

  async function houseFile(link: unknown): Promise<SettingsBundle["house"]> {
    if (typeof link !== "string" || !link.trim()) return { problem: "no-file" };
    const id = driveFileId(link);
    if (!id) return { problem: "bad-link" };
    const headers = { Authorization: `Bearer ${await options.getDriveToken()}` };
    const meta = await doFetch(`${DRIVE}/${encodeURIComponent(id)}?fields=size,mimeType&supportsAllDrives=true`, { headers, signal: timeout() });
    if (meta.status === 403 || meta.status === 404) return { problem: "not-shared" };
    if (!meta.ok) throw await DocsApiError.from(meta);
    const file = FileSchema.parse(await meta.json());
    if (file.size !== undefined && Number(file.size) > HOUSE_FILE_MAX_BYTES) return { problem: "too-big" };
    if (file.mimeType && file.mimeType !== "image/svg+xml" && !file.mimeType.startsWith("text/")) return { problem: "not-svg" };
    const res = await doFetch(`${DRIVE}/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, { headers, signal: timeout() });
    if (res.status === 403 || res.status === 404) return { problem: "not-shared" };
    if (!res.ok) throw await DocsApiError.from(res);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > HOUSE_FILE_MAX_BYTES) return { problem: "too-big" };
    return { svg: new TextDecoder("utf-8", { fatal: false }).decode(bytes) };
  }

  return async () => {
    const headers = { Authorization: `Bearer ${await options.getSheetsToken()}` };
    const sheet = `${SHEETS}/${encodeURIComponent(options.sheetId)}`;
    // Which tabs there are first: asking for a tab that isn't there fails the whole read, and an
    // older Sheet has no Trusted senders tab (then the rules Doc's list is used).
    const tabs = await doFetch(`${sheet}?fields=${encodeURIComponent("sheets.properties.title")}`, { headers, signal: timeout() });
    if (!tabs.ok) throw await DocsApiError.from(tabs);
    const trustedTab = trustedSendersTab(TabsSchema.parse(await tabs.json()).sheets.map((t) => t.properties.title));
    const wanted = ["Board!A1:B60", "People!A1:C60", ...(trustedTab ? [tabRange(trustedTab, "A1:A200")] : [])];
    const ranges = wanted.map((r) => `ranges=${encodeURIComponent(r)}`).join("&");
    const res = await doFetch(`${sheet}/values:batchGet?${ranges}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`, {
      headers,
      signal: timeout(),
    });
    if (!res.ok) throw await DocsApiError.from(res);
    const valueRanges = ValuesSchema.parse(await res.json()).valueRanges.map((r) => r.values ?? []);
    if (valueRanges.length !== wanted.length) throw new Error("settings sheet: wrong number of ranges");
    const [board, people, trusted] = valueRanges as [unknown[][], unknown[][], unknown[][] | undefined];
    const values = boardValues(board);
    const personalised = ["personalised", "personalized"].includes(labelKey(values.house));
    const bundle: SettingsBundle = {
      board,
      people,
      trusted: trustedTab ? (trusted ?? []) : null,
      house: personalised ? await houseFile(values.houseFile) : null,
    };
    return JSON.stringify(bundle);
  };
}
