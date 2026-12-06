import { createContext } from "hono/jsx";

/**
 * Making the board feel like an app rather than a website, on every page
 * (the board's tabs and the plain pages alike), from Layout:
 *
 * - A tap that leaves the page answers at once: the button looks pressed,
 *   and if the next page takes more than a moment, a bar slides along the
 *   top (NAV_SCRIPT). Before, the old page just sat there until the new one
 *   arrived, so a button felt as if it hadn't been tapped.
 * - Going from one page to the next fades across instead of flashing white
 *   (cross-document view transitions, Chrome 126+; NAV_CSS). A browser
 *   without them just changes page, as before.
 *
 * Neither changes what a link or form does: without script, or in an older
 * browser, every page works exactly as it did.
 */

/** This request's script nonce, for Layout's NAV_SCRIPT. The board's routes provide it (see `html` in routes/board.tsx). */
export const NonceContext = createContext<string | undefined>(undefined);

/** How long a tap waits for the next page before the bar shows: a quick page never flickers it. */
export const NAV_BAR_DELAY_MS = 150;
/** If nothing has come after this long (the network went), the pressed look and the bar go, so the page isn't stuck looking busy. */
export const NAV_GIVE_UP_MS = 20_000;

export const NAV_CSS = `
  @view-transition { navigation: auto; }
  ::view-transition-old(root), ::view-transition-new(root) { animation-duration: 180ms; }
  @media (prefers-reduced-motion: reduce) {
    ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation: none !important; }
  }
  /* The bar along the top while the next page comes (NAV_SCRIPT). */
  #fb-going { position: fixed; top: 0; left: 0; right: 0; height: 6px; overflow: hidden; z-index: 1000; pointer-events: none; opacity: 0; transition: opacity 0.1s; }
  #fb-going::before { content: ""; position: absolute; top: 0; bottom: 0; left: 0; width: 40%; background: #2E5B45; animation: fb-going 1.1s ease-in-out infinite; }
  .night #fb-going::before { background: #7CC4A0; }
  html.fb-going #fb-going { opacity: 1; transition-delay: ${NAV_BAR_DELAY_MS}ms; }
  @keyframes fb-going { from { transform: translateX(-100%); } to { transform: translateX(250%); } }
  /* The control that was tapped, while its page comes. */
  .going { opacity: 0.6; }
`;

/**
 * Tap feedback for links and forms that leave the page. Links within the
 * board's own address only (not a "#" on the same page, a new window or a
 * download). A form or link the page handles itself (the board's buttons
 * in the background, its tabs in place, an island) has already called
 * preventDefault, and is left alone: those show their own busy state, and
 * can call window.fbNav.going and stop.
 */
export const NAV_SCRIPT = `
(function () {
  var root = document.documentElement;
  if (!document.addEventListener || !root.classList || !document.body) { return; }
  var bar = document.createElement("div");
  bar.id = "fb-going";
  bar.setAttribute("aria-hidden", "true");
  document.body.appendChild(bar);
  var pressed = null;
  var timer = null;
  function stop() {
    root.classList.remove("fb-going");
    if (pressed) { pressed.classList.remove("going"); pressed = null; }
    if (timer) { clearTimeout(timer); timer = null; }
  }
  function going(control) {
    stop();
    if (control && control.classList) { control.classList.add("going"); pressed = control; }
    root.classList.add("fb-going");
    timer = setTimeout(stop, ${NAV_GIVE_UP_MS});
  }
  window.fbNav = { going: going, stop: stop };

  // A link that loads another page of the board in this window.
  function leaves(link, e) {
    if (e.button || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) { return false; }
    if (link.target && link.target !== "_self") { return false; }
    if (link.hasAttribute("download") || link.origin !== window.location.origin) { return false; }
    var here = window.location.pathname + window.location.search;
    return !(link.pathname + link.search === here && link.hash);
  }
  document.addEventListener("click", function (e) {
    if (e.defaultPrevented) { return; }
    var link = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (link && leaves(link, e)) { going(link); }
  });
  document.addEventListener("submit", function (e) {
    if (e.defaultPrevented) { return; }
    going(e.submitter || e.target);
  });
  // Back (or Fully Kiosk's own back) can bring this page back from memory, still looking busy.
  window.addEventListener("pageshow", stop);
})();
`;
