/**
 * How fast this screen runs the board's script (#202): /board?check=speed,
 * linked from /board/screen. The board loads SPEED_CHECK_ROUNDS times in a
 * row, and each time the script below times the islands bundle (#86): how
 * long it took to fetch, to load and start (compile and run its top level,
 * up to the "fb-islands-start" mark in islands/main.tsx), and to bring the
 * board to life (mount every island, up to "fb-islands-ready"). It then
 * shows a row per load, what the browser says about the hardware, and a
 * verdict on the islands budget.
 *
 * The first load may have to download the bundle; the rest come from the
 * cache, as nearly every load on the wall screen does, so the verdict uses
 * those. Nothing is sent anywhere: the numbers stay on the screen, kept
 * between loads in sessionStorage. Like the motion check, it holds the
 * minute's reload while it runs and for MOTION_CHECK_MS.keep after.
 */
import { MOTION_CHECK_MS } from "./moments.js";

export const SPEED_CHECK_ROUNDS = 5;

/** Script start-up (ms, the cached loads' median) at or under each limit gets that verdict. */
export const SPEED_LIMITS = { plenty: 50, fine: 150, tight: 300 } as const;

export function SpeedCheck(props: { bundleKb: number | null; budgetKb: number }) {
  return (
    <section class="check" id="fb-speed">
      <h2>How fast this screen runs the board's script</h2>
      <p id="fb-speed-status">
        {props.bundleKb === null
          ? "The board's script isn't loaded here, so there's nothing to time."
          : `Starting. The board loads ${SPEED_CHECK_ROUNDS} times in a row; leave the screen alone until it says Done (a few seconds).`}
      </p>
      <noscript>
        <p>This check needs JavaScript, and it's off in this browser. With JavaScript off, the board uses its plain forms and has no script to time.</p>
      </noscript>
      <table>
        <thead>
          <tr>
            <th>Load</th>
            <th>Script</th>
            <th>Load and start</th>
            <th>Bring to life</th>
            <th>Start-up</th>
            <th>Board ready</th>
            <th>Long tasks</th>
          </tr>
        </thead>
        <tbody id="fb-speed-rows"></tbody>
      </table>
      <p id="fb-speed-verdict" class="speed-verdict"></p>
      <p id="fb-speed-hardware"></p>
      <p class="check-note">
        {props.bundleKb === null ? "" : `The script is ${props.bundleKb} KB compressed; its budget is ${props.budgetKb} KB. `}
        Start-up is loading and starting the script plus bringing the board to life. Board ready is from asking for the page to the board being usable. A long task is a time
        the browser was busy for more than 50 ms, which freezes the screen. <a href="/board">Back to the board</a>
      </p>
    </section>
  );
}

export const SPEED_CHECK_CSS = `
  .speed-verdict { font-size: 24px; font-weight: 600; margin: 8px 0; }
`;

export const SPEED_CHECK_SCRIPT = `
(function () {
  var status = document.getElementById("fb-speed-status");
  var rows = document.getElementById("fb-speed-rows");
  var verdictLine = document.getElementById("fb-speed-verdict");
  var hardwareLine = document.getElementById("fb-speed-hardware");
  if (!status || !rows || !verdictLine || !hardwareLine) { return; }
  var perf = window.performance;
  if (!perf || !perf.mark || !perf.getEntriesByType || !perf.getEntriesByName) {
    status.textContent = "This browser can't run the check.";
    return;
  }
  var ROUNDS = ${SPEED_CHECK_ROUNDS};
  var LIMITS = ${JSON.stringify(SPEED_LIMITS)};
  var KEEP = ${MOTION_CHECK_MS.keep};
  var KEY = "fb-speed-check";
  var BUNDLE = /\\/board\\/static\\/islands\\.[0-9a-f]+\\.js$/;

  // This script runs just before the islands bundle: from here on is the bundle's.
  perf.mark("fb-islands-before");
  var longCount = 0, longMs = 0, observing = false;
  try {
    new PerformanceObserver(function (list) {
      var entries = list.getEntries();
      for (var i = 0; i < entries.length; i++) { longCount++; longMs += entries[i].duration; }
    }).observe({ entryTypes: ["longtask"] });
    observing = true;
  } catch (err) {}

  var round = Number((/[?&]round=(\\d+)/.exec(window.location.search) || [])[1]) || 1;
  var moments = window.fbMoments;
  if (moments) { moments.hold(true); }

  function first(list) { return list && list.length ? list[0] : null; }
  function ms(n) { return Math.round(n) + " ms"; }

  function read() {
    var res = null;
    var resources = perf.getEntriesByType("resource");
    for (var i = 0; i < resources.length; i++) { if (BUNDLE.test(resources[i].name)) { res = resources[i]; } }
    var before = first(perf.getEntriesByName("fb-islands-before"));
    var start = first(perf.getEntriesByName("fb-islands-start"));
    var ready = first(perf.getEntriesByName("fb-islands-ready"));
    if (!res || !before || !start || !ready) { return null; }
    // The bundle starts once it has arrived and the page has got this far, whichever is later.
    var from = Math.max(before.startTime, res.responseEnd);
    return {
      // Not always transferSize 0: the Elo reports a small figure for a cached script, and the "fetch" takes under 1 ms.
      cached: res.transferSize === 0 || (res.encodedBodySize > 0 && res.transferSize < res.encodedBodySize) || res.responseEnd - res.startTime < 1,
      kb: Math.round((res.decodedBodySize || 0) / 1024),
      fetch: res.responseEnd - res.startTime,
      load: start.startTime - from,
      mount: ready.startTime - start.startTime,
      ready: ready.startTime,
      longCount: observing ? longCount : null,
      longMs: longMs
    };
  }

  function stored() {
    try { return JSON.parse(window.sessionStorage.getItem(KEY) || "[]"); } catch (err) { return []; }
  }
  function store(list) {
    try { window.sessionStorage.setItem(KEY, JSON.stringify(list)); return true; } catch (err) { return false; }
  }
  function forget() {
    try { window.sessionStorage.removeItem(KEY); } catch (err) {}
  }

  function row(cells) {
    var tr = document.createElement("tr");
    for (var i = 0; i < cells.length; i++) {
      var td = document.createElement("td");
      td.textContent = cells[i];
      tr.appendChild(td);
    }
    rows.appendChild(tr);
  }

  function median(values) {
    var s = values.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  function verdict(list) {
    // Loads from the cache are what the wall screen nearly always does; the first may have downloaded.
    var cached = list.filter(function (r) { return r.cached; });
    var use = cached.length ? cached : list;
    var startUp = Math.round(median(use.map(function (r) { return r.load + r.mount; })));
    var load = Math.round(median(use.map(function (r) { return r.load; })));
    var what = startUp <= LIMITS.plenty ? "Plenty of headroom: the board's script starts in about " + startUp + " ms. There's plenty of room within the budget."
      : startUp <= LIMITS.fine ? "Fine: the board's script starts in about " + startUp + " ms. There's room to grow, within reason."
      : startUp <= LIMITS.tight ? "Tight: the board's script takes about " + startUp + " ms to start. Keep the budget."
      : "Slow: the board's script takes about " + startUp + " ms to start. Keep the budget, and think about splitting the script.";
    return what + " A script twice the size would add about " + load + " ms.";
  }

  function hardware() {
    var nav = window.navigator || {};
    var parts = [];
    if (nav.hardwareConcurrency) { parts.push(nav.hardwareConcurrency + " processor cores"); }
    if (nav.deviceMemory) { parts.push("about " + nav.deviceMemory + " GB of memory"); }
    if (window.screen && window.screen.width) {
      parts.push("a " + window.screen.width + " by " + window.screen.height + " screen");
    }
    return parts.length ? "The browser says this screen has " + parts.join(", ") + " (it rounds the memory)." : "The browser doesn't say what hardware this screen has.";
  }

  function show(list) {
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      row([
        String(i + 1),
        r.cached ? "From the cache" : "Downloaded " + r.kb + " KB in " + ms(r.fetch),
        ms(r.load),
        ms(r.mount),
        ms(r.load + r.mount),
        ms(r.ready),
        r.longCount === null ? "Not available" : r.longCount + " (" + ms(r.longMs) + ")"
      ]);
    }
    verdictLine.textContent = verdict(list);
    hardwareLine.textContent = hardware();
    status.textContent = "Done. These results stay here for 10 minutes, then the board goes back to normal.";
    if (window.history && window.history.replaceState) { window.history.replaceState(null, "", "/board"); }
    setTimeout(function () { if (moments) { moments.hold(false); } }, KEEP);
  }

  function measured() {
    var r = read();
    if (!r) {
      forget();
      status.textContent = "Couldn't time the board's script on this screen.";
      if (moments) { moments.hold(false); }
      return;
    }
    var list = round === 1 ? [] : stored();
    list.push(r);
    // Another load, unless that was the last (or this browser can't keep results between loads).
    if (round < ROUNDS && list.length < ROUNDS && store(list)) {
      status.textContent = "Measuring: load " + round + " of " + ROUNDS + "...";
      setTimeout(function () { window.location.replace("/board?check=speed&round=" + (round + 1)); }, 300);
      return;
    }
    forget();
    show(list);
  }

  window.addEventListener("load", function () { setTimeout(measured, 0); });
})();
`;
