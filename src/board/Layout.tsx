import { useContext, type Child } from "hono/jsx";
import { NAV_CSS, NAV_SCRIPT, NonceContext } from "./nav.js";

/**
 * The HTML shell every board page shares. Kept deliberately plain: the wall
 * screen's browser is Chrome 138 (Fully Kiosk, with Chrome as its WebView), so
 * no newer CSS without a fallback, and the only client framework is the
 * optional Preact islands (see view.tsx).
 */
export function Layout(props: {
  title: string;
  children: Child;
  /** Reload every N seconds with a meta refresh. */
  refreshSeconds?: number;
  /** Where the meta refresh goes (by default, the same address). Must be a same-site path. */
  refreshUrl?: string;
  /** Put the meta refresh inside <noscript>: the page's own script refreshes it more carefully. */
  refreshOnlyWithoutScript?: boolean;
  /** Load the board's font from Google Fonts (falls back to the system font). */
  fonts?: boolean;
  bodyClass?: string;
}) {
  const content = props.refreshUrl ? `${props.refreshSeconds};url=${props.refreshUrl}` : String(props.refreshSeconds);
  // Tap feedback needs this request's nonce; a page rendered without one (a test, say) works as before, without it.
  const nonce = useContext(NonceContext);
  const refresh = props.refreshSeconds ? <meta http-equiv="refresh" content={content} /> : null;
  return (
    <html lang="en-GB">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex, nofollow" />
        {refresh && props.refreshOnlyWithoutScript ? <noscript>{refresh}</noscript> : refresh}
        <title>{props.title}</title>
        {props.fonts ? (
          <link
            rel="stylesheet"
            href="https://fonts.googleapis.com/css2?family=Atkinson+Hyperlegible+Next:wght@400;500;700&display=swap"
          />
        ) : null}
        <style dangerouslySetInnerHTML={{ __html: baseStyles + NAV_CSS }} />
      </head>
      <body class={props.bodyClass}>
        {props.children}
        {nonce ? <script nonce={nonce} dangerouslySetInnerHTML={{ __html: NAV_SCRIPT }} /> : null}
      </body>
    </html>
  );
}

const baseStyles = `
  html, body { margin: 0; padding: 0; }
  body {
    background: #F3F0E8;
    color: #1B1F1C;
    font-family: "Atkinson Hyperlegible Next", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    font-size: 22px;
    line-height: 1.35;
  }
  main { padding: 40px; }
  h1 { margin: 0 0 16px; font-size: 48px; }
  p { margin: 0 0 12px; }
`;
