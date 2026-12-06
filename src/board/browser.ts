/**
 * Reads a browser's User-Agent header into something a person can read on
 * the "This screen" page, so we can see what the wall screen's browser can
 * run. The header is outside input: it's only shown back to the signed-in
 * screen (escaped by JSX), never logged or stored.
 *
 * Newer Chrome reports a frozen Android version ("Android 10; K"), but the
 * Chrome major version is always real, and that's what matters here.
 */

export interface BrowserInfo {
  /** For example "Chrome 63 on Android 8.1", or "Unknown browser". */
  summary: string;
  /** Chrome or Android WebView major version, if it is one. */
  chromeMajor: number | null;
  webView: boolean;
  /** Whether it's at least the board's floor (BOARD_CHROME_FLOOR), the browser the islands are built for. */
  modern: boolean | null;
}

/**
 * The oldest Chrome the board's islands are built for: the Elo's Fully Kiosk
 * Browser uses Chrome 138 as its WebView (measured on /board/screen, 28 Nov
 * 2026; it was 101 before Chrome was updated by hand). 138 is the last Chrome
 * for Android 8, so it stays there. scripts/build-islands.ts targets the same
 * version; a test checks they agree.
 */
export const BOARD_CHROME_FLOOR = 138;

export function describeBrowser(userAgent: string | undefined): BrowserInfo {
  const ua = (userAgent ?? "").slice(0, 500);
  const chrome = /(?:Chrome|CriOS)\/(\d{1,4})\./.exec(ua);
  const chromeMajor = chrome ? Number(chrome[1]) : null;
  const webView = /; wv\)/.test(ua) || /Version\/\d+\.\d+ Chrome\//.test(ua);
  const android = /Android (\d{1,2}(?:\.\d{1,2})?)/.exec(ua);
  const ios = /(?:iPhone|iPad); CPU (?:iPhone )?OS (\d{1,2})_(\d{1,2})/.exec(ua);
  const safari = !chrome && /Version\/(\d{1,3})(?:\.\d+)*.*Safari\//.exec(ua);
  const firefox = /Firefox\/(\d{1,4})\./.exec(ua);

  const os = android ? `Android ${android[1]}` : ios ? `iOS ${ios[1]}.${ios[2]}` : /Mac OS X/.test(ua) ? "a Mac" : /Windows/.test(ua) ? "Windows" : null;
  const name = chrome
    ? `${webView ? "Android WebView" : "Chrome"} ${chromeMajor}`
    : firefox
      ? `Firefox ${firefox[1]}`
      : safari
        ? `Safari ${safari[1]}`
        : null;

  const summary = name ? (os ? `${name} on ${os}` : name) : os ? `Unknown browser on ${os}` : "Unknown browser";
  return { summary, chromeMajor, webView, modern: chromeMajor === null ? null : chromeMajor >= BOARD_CHROME_FLOOR };
}
