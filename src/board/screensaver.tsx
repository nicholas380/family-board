import { HOUSE_FRAME } from "./house.js";
import { Layout } from "./Layout.js";
import { MOMENTS_CSS, MOMENTS_SCRIPT } from "./moments.js";
import type { Touches } from "./seasonal.js";
import type { BoardSettings } from "./settings.js";
import { HEADER, HouseFrame, lookCss } from "./view.js";

/**
 * /board/screensaver: the header's green, all over, with the house in the
 * middle at about 80% of the screen's width and its moments still playing.
 * Fully Kiosk shows it as its URL screensaver and goes back to the board when
 * someone comes near, and it dims the screen itself, so the page stays one
 * colour (the header's night green, like the header).
 *
 * No data: it reloads every few minutes only to pick up the night touches and the
 * seasonal touches. Without JavaScript the house is still there, at the size
 * for the Elo's 1080 px width, and still drifts.
 */

/** How often the page reloads, in seconds. */
export const SCREENSAVER_REFRESH_SECONDS = 10 * 60;

/** The house's share of the screen's width. */
export const SCREENSAVER_WIDTH = 0.8;

/**
 * A slow drift of a few px, so the drawing doesn't sit on the same pixels for
 * hours. Too slow to see moving. Each load starts it where the time of day
 * says, so the reloads don't keep resetting it to the start.
 */
export const SCREENSAVER_DRIFT = { px: 16, seconds: 30 * 60 } as const;

/** How far into the drift cycle a local "HH:MM" is, in seconds. */
export function driftOffset(time: string): number {
  const [h, m] = time.split(":").map(Number) as [number, number];
  return ((h * 60 + m) * 60) % SCREENSAVER_DRIFT.seconds;
}

/** The house's scale on the Elo (1080 px wide, portrait), for when there's no script to measure. */
const ELO_SCALE = Math.round(((1080 * SCREENSAVER_WIDTH) / HOUSE_FRAME.width) * 1000) / 1000;

const d = SCREENSAVER_DRIFT.px;

export const SCREENSAVER_CSS = `
  body.saver { --header-green: ${HEADER.green}; --header-gold: ${HEADER.gold}; margin: 0; height: 100vh; overflow: hidden; background: var(--header-green); }
  /* Night: the header's own night green (the same black wash; no color-mix() before Chrome 111). */
  body.saver.night { background: linear-gradient(rgba(0, 0, 0, ${HEADER.nightShade}), rgba(0, 0, 0, ${HEADER.nightShade})), var(--header-green); }
  .saver-stage { position: fixed; inset: 0; display: flex; align-items: center; justify-content: center; }
  .saver-drift { animation: fb-drift ${SCREENSAVER_DRIFT.seconds}s linear infinite; }
  /* Scaled as a whole, so the moments stay where they belong on the drawing. */
  .saver-scale { transform: scale(${ELO_SCALE}); }
  .saver .house { position: relative; color: var(--header-gold); width: ${HOUSE_FRAME.width}px; height: ${HOUSE_FRAME.height}px; overflow: hidden; display: flex; align-items: flex-end; }
  .saver .house-svg { display: block; max-width: 100%; height: auto; }
  @keyframes fb-drift {
    0%, 100% { transform: translate(0, 0); }
    25% { transform: translate(${d}px, ${-d * 0.75}px); }
    50% { transform: translate(${-d * 0.875}px, ${d * 0.625}px); }
    75% { transform: translate(${d * 0.625}px, ${d * 0.875}px); }
  }
`;

/** Fits the house to this screen: 80% of the width, but never taller than 80% of the height. */
export const SCREENSAVER_SCRIPT = `
(function () {
  var el = document.getElementById("fb-saver");
  if (!el) { return; }
  function fit() {
    var s = Math.min(window.innerWidth * ${SCREENSAVER_WIDTH} / ${HOUSE_FRAME.width}, window.innerHeight * ${SCREENSAVER_WIDTH} / ${HOUSE_FRAME.height});
    if (s > 0) { el.style.transform = "scale(" + s.toFixed(3) + ")"; }
  }
  fit();
  window.addEventListener("resize", fit);
})();
`;

export function ScreensaverPage(props: {
  nonce: string;
  night: boolean;
  nightColours: boolean;
  date: string;
  time: string;
  touches: Touches;
  settings: Pick<BoardSettings, "palette" | "house" | "boardName">;
}) {
  return (
    <Layout title={props.settings.boardName} refreshSeconds={SCREENSAVER_REFRESH_SECONDS} bodyClass={props.nightColours ? "saver night" : "saver"}>
      <style dangerouslySetInnerHTML={{ __html: SCREENSAVER_CSS + MOMENTS_CSS + lookCss(props.settings) }} />
      <div class="saver-stage">
        <div class="saver-drift" style={`animation-delay: -${driftOffset(props.time)}s`}>
          <div class="saver-scale" id="fb-saver">
            <HouseFrame date={props.date} night={props.night} touches={props.touches} look={props.settings.house} />
          </div>
        </div>
      </div>
      <script nonce={props.nonce} dangerouslySetInnerHTML={{ __html: SCREENSAVER_SCRIPT + MOMENTS_SCRIPT }} />
    </Layout>
  );
}
