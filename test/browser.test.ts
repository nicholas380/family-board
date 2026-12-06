import { describe, expect, it } from "vitest";
import { describeBrowser } from "../src/board/browser.js";

describe("reading a browser's User-Agent", () => {
  it.each([
    [
      "an old Android 8.1 WebView",
      "Mozilla/5.0 (Linux; Android 8.1.0; Elo-i3-22Std Build/OPM1; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/61.0.3163.98 Safari/537.36",
      { summary: "Android WebView 61 on Android 8.1", chromeMajor: 61, webView: true, modern: false },
    ],
    [
      "the Elo's WebView before Chrome was updated: now under the floor",
      "Mozilla/5.0 (Linux; Android 8.1.0; Elo-i3-22Std Build/OPM1; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/101.0.4951.61 Safari/537.36",
      { summary: "Android WebView 101 on Android 8.1", chromeMajor: 101, webView: true, modern: false },
    ],
    [
      "the Elo's WebView now (Chrome 138, the floor)",
      "Mozilla/5.0 (Linux; Android 8.1.0; Elo-i3-22Std Build/OPM1; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/138.0.7204.169 Safari/537.36",
      { summary: "Android WebView 138 on Android 8.1", chromeMajor: 138, webView: true, modern: true },
    ],
    [
      "Chrome on Android, with the frozen Android version",
      "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36",
      { summary: "Chrome 140 on Android 10", chromeMajor: 140, webView: false, modern: true },
    ],
    [
      "Safari on an iPhone",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1",
      { summary: "Safari 18 on iOS 18.6", chromeMajor: null, webView: false, modern: null },
    ],
    [
      "Chrome on a Mac",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
      { summary: "Chrome 141 on a Mac", chromeMajor: 141, webView: false, modern: true },
    ],
    ["nothing at all", undefined, { summary: "Unknown browser", chromeMajor: null, webView: false, modern: null }],
  ])("%s", (_name, ua, expected) => {
    expect(describeBrowser(ua)).toEqual(expected);
  });
});
