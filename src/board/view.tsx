import { raw } from "hono/html";
import type { Child } from "hono/jsx";
import { addDays, dayNameOf } from "../time.js";
import { anchorFor, type AttentionItem } from "./attention.js";
import type { BoardItem } from "./data.js";
import type { HouseLook } from "./house.js";
import { Layout } from "./Layout.js";
import { type Touches, touchesFor } from "./seasonal.js";
import { MOTION_CHECK_CSS, MOTION_CHECK_SCRIPT, MotionCheck, Moments, MOMENTS_CSS, MOMENTS_SCRIPT, momentsPlaceCss } from "./moments.js";
import { SPEED_CHECK_CSS, SPEED_CHECK_SCRIPT, SpeedCheck } from "./speedCheck.js";
import { type BoardSettings, colourFor, NIGHT_SHADE, PALETTES, type PaletteName, PERSON_COLOURS } from "./settings.js";
import { aboutNames } from "../integrations/eventDescription.js";
import { isMoveProject } from "../integrations/types.js";
import { ADD_TOGGLE_ID, DRAFT_ID, LATER_ID, IDLE_MS, INPUT_EVENTS, MESSAGES, ORIGINAL_EMAIL, originalFileLabel, REFRESH_LIMIT_MS, trayActions, whoAndDoer, type ItemsProps, type RowView, type UndoAction } from "./shared.js";

/**
 * The pieces every board tab shares: the header with the house drawing and
 * clock, the attention strip, the tab bar, item rows and the footer.
 *
 * Everything works without JavaScript (links and plain forms). The one small
 * script (BOARD_SCRIPT) runs on the wall screen's browser (Chrome 138): it
 * ticks the clock, fades between attention items, and refreshes the page
 * only after checking the service can be reached, so a dropped connection
 * never replaces the board with a browser error page.
 *
 * On top of that, a few parts are Preact islands (src/board/islands/): the
 * server HTML is wrapped in <Island>, and the islands bundle replaces it
 * once it has loaded. If it doesn't load, the forms underneath still work.
 */

export interface ShellProps {
  title: string;
  tab: "home" | "calendar" | "tasks" | "shopping";
  /** Per-request nonce for the inline script (Content-Security-Policy). */
  nonce: string;
  /** Where the Preact islands bundle is served, if it's built. Loaded with the same nonce. */
  islandsSrc?: string;
  csrf: string;
  screen: string;
  /** The dim window (overnight): the logo's night touches. */
  night: boolean;
  /** The night colour scheme: the family's choice (settings.scheme, #231). */
  nightColours: boolean;
  settings: BoardSettings;
  /** Local time and date when the page was rendered. */
  time: string;
  date: string;
  dayName: string;
  attention: AttentionItem[];
  unavailable: string[];
  message?: string;
  /** An Undo button to show with the message: re-open a ticked task, put a kept item back to check, or put back a deleted shopping item. */
  undo?: UndoAction;
  /** Without JavaScript, the page refreshes to this address (by default, the same one). */
  refreshUrl?: string;
  /** Show the speed check (/board?check=speed, from /board/screen, #202): the script's size and budget, in KB. */
  speedCheck?: { bundleKb: number | null; budgetKb: number };
  /** Show the header moments' motion check (/board?check=moments, from /board/screen). */
  motionCheck?: boolean;
  children: Child;
}

export const TABS: { id: ShellProps["tab"]; label: string; href: string }[] = [
  { id: "home", label: "Home", href: "/board" },
  { id: "calendar", label: "Calendar", href: "/board/calendar" },
  { id: "tasks", label: "Tasks", href: "/board/tasks" },
  { id: "shopping", label: "Shopping", href: "/board/shopping" },
];

/** Where an action form sends you back to. */
export const BACK_PATHS: Record<ShellProps["tab"], string> = {
  home: "",
  calendar: "/calendar",
  tasks: "/tasks",
  shopping: "/shopping",
};


const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "Monday 23 November" */
export function longDate(date: string, dayName: string): string {
  return `${dayName} ${dayMonth(date)}`;
}

/** "23 November" */
export function dayMonth(date: string): string {
  return `${Number(date.slice(8, 10))} ${MONTHS[Number(date.slice(5, 7)) - 1]}`;
}

/** "Today", "Tomorrow", "Wed 25", or "Sat 21" for past days. */
export function shortDay(date: string, today: string): string {
  if (date === today) return "Today";
  if (date === addDays(today, 1)) return "Tomorrow";
  return `${dayNameOf(date).slice(0, 3)} ${Number(date.slice(8, 10))}`;
}

/** True when the rules Doc gives this exact name ("Grandma & Grandpa" included) its own colour. */
const hasOwnColour = (name: string | null, settings: BoardSettings) => !!name && !!settings.colours[name.trim().toLowerCase()];

/**
 * A person's colour. A name the Doc gives a colour keeps it, even one with
 * "&" or "and" in it. Otherwise, for "Jo, Robin" (an event about both)
 * it's the first one's; see `aboutColours` for all.
 */
export function personColour(name: string | null, settings: BoardSettings, nightColours: boolean): string {
  const c = PERSON_COLOURS[colourFor(hasOwnColour(name, settings) ? name : (aboutNames(name)[0] ?? name), settings)];
  return nightColours ? c.night : c.day;
}

/** One colour for each person in "Jo, Robin", or just the one when the Doc gives the whole line a colour. */
export function aboutColours(about: string | null, settings: BoardSettings, nightColours: boolean): string[] {
  if (hasOwnColour(about, settings)) return [personColour(about, settings, nightColours)];
  return aboutNames(about).map((n) => personColour(n, settings, nightColours));
}

/** A hidden-field form posting one board action. Every form carries the CSRF token. */
export function ActionForm(props: {
  action: string;
  item: Pick<BoardItem, "kind" | "id">;
  csrf: string;
  back: string;
  class: string;
  label: string;
  ariaLabel?: string;
  /** More hidden fields. */
  extra?: Record<string, string>;
  children?: Child;
}) {
  return (
    <form method="post" action={`/board/actions/${props.action}`} class="inline">
      <input type="hidden" name="_csrf" value={props.csrf} />
      <input type="hidden" name="kind" value={props.item.kind} />
      <input type="hidden" name="id" value={props.item.id} />
      <input type="hidden" name="back" value={props.back} />
      {Object.entries(props.extra ?? {}).map(([name, value]) => (
        <input type="hidden" name={name} value={value} />
      ))}
      {/* Filled in by BOARD_SCRIPT with how far down the page was, so the board comes back at the same place. */}
      <input type="hidden" name="y" value="" />
      <button type="submit" class={props.class} aria-label={props.ariaLabel}>
        {props.children ?? props.label}
      </button>
    </form>
  );
}

export interface RowOptions {
  back: string;
  today: string;
  settings: BoardSettings;
  nightColours: boolean;
  /** Show Confirm and × for Proposed items (the Needs sorting lists). */
  sorting?: boolean;
  /** The Shopping list: × deletes the item instead of the Note and "I'll do it" links, and an item is just its title (no description under it). */
  shopping?: boolean;
  /**
   * The Calendar tab's list, under a heading for each day: the day isn't
   * repeated, all-day events say so, every event gets Note, and only a
   * suggested (Proposed) event Family Board made gets Confirm and ×.
   */
  calendar?: boolean;
  /** Who can say "I'll do it" (the people with phones set up). */
  people?: string[];
  /** The household's names, for "Who's it about?" on an event (#132). Without any, there's no picker. */
  aboutNames?: string[];
  /** Items can be changed from the board: rows get a Change button (never Shopping). */
  change?: boolean;
  /** Offer Speak on the Change and Note boxes (#109; needs the islands). */
  mic?: boolean;
}

/** Works out what a row shows and which buttons it gets. */
export function rowView(item: BoardItem, opts: RowOptions): RowView {
  const { today } = opts;
  const query = `kind=${item.kind}&id=${encodeURIComponent(item.id)}&back=${encodeURIComponent(opts.back)}`;
  const canClaim =
    !opts.shopping && item.kind === "task" && !item.proposed && item.project !== "Shopping" && (opts.people?.length ?? 0) > 0;
  // On the Calendar list, × is only for Family Board's own suggestions: never a person's event.
  const suggested = Boolean(opts.calendar && item.proposed && item.createdByService);
  const { who, doer } = whoAndDoer(item.about, item.assignee);
  const when: string[] = [];
  if (item.kind === "event" && item.date && !opts.calendar) when.push(shortDay(item.date, today));
  const allDay = item.kind === "event" && !item.time && Boolean(opts.calendar);
  // An event over several days says when it ends: "17:00, until Sun 25 18:00", or "All day, until Sun 25".
  const until = item.lastDate ? `until ${shortDay(item.lastDate, today).replace(/^To(day|morrow)$/, "to$1")}` : "";
  const endsAt = item.endTime && item.endTime !== "00:00" ? ` ${item.endTime}` : "";
  if (item.time && until) when.push(`${item.time}, ${until}${endsAt}`);
  else if (item.time) when.push(item.endTime ? `${item.time}–${item.endTime}` : item.time);
  else if (allDay && until) when.push(item.endTime ? `${until.replace(/^u/, "U")}${endsAt}` : `All day, ${until}`);
  else if (allDay) when.push("All day");
  if (item.kind === "task" && item.date) {
    when.push(item.date < today ? `overdue since ${shortDay(item.date, today)}` : `due ${shortDay(item.date, today).toLowerCase()}`);
  }
  const row: RowView = {
    kind: item.kind,
    id: item.id,
    anchor: anchorFor(item),
    title: item.title,
    proposed: item.proposed,
    meta: [...when, opts.shopping ? "" : item.note].filter(Boolean).join(" · "),
    late: item.kind === "task" && item.date !== null && item.date < today,
    ...(allDay ? { allDay: true } : {}),
    who,
    colour: personColour(who, opts.settings, opts.nightColours),
    doer,
    doerColour: doer ? personColour(doer, opts.settings, opts.nightColours) : "",
    notes: item.boardNotes,
    ...(item.source && !opts.shopping ? { source: item.source } : {}),
    ...(item.details && !opts.shopping ? { details: item.details, metaWhen: when.join(" · ") } : {}),
    ...(item.emailId && !opts.shopping ? { original: { href: `/board/original?${query}`, label: ORIGINAL_EMAIL } } : {}),
    ...(item.sharedFile && !opts.shopping
      ? { originalFile: { href: `/board/original/shared?${query}`, label: originalFileLabel(item.sharedFile.kind) } }
      : {}),
    confirm: Boolean(opts.sorting && item.proposed) || suggested,
    dismiss: Boolean(opts.sorting && item.createdByService) || suggested,
    note: !opts.shopping && !opts.sorting,
    delete: Boolean(opts.shopping),
    claimHref: canClaim ? `/board/claim?${query}` : null,
    claimed: canClaim && Boolean(item.assignee),
    about: item.about,
    aboutColour: personColour(item.about, opts.settings, opts.nightColours),
    whoColours: aboutColours(who, opts.settings, opts.nightColours),
    aboutHref: item.kind === "event" && !opts.shopping && (opts.aboutNames?.length ?? 0) > 0 ? `/board/about?${query}` : null,
    changeHref: opts.change && !opts.shopping && item.project !== "Shopping" ? `/board/change?${query}` : null,
  };
  // Move between Admin, Home and Kids (#168): a task in one of those, never Shopping.
  if (item.kind === "task" && !opts.shopping && item.project && isMoveProject(item.project)) {
    row.project = item.project;
    row.moveHref = `/board/move?${query}`;
  }
  // A task into an event, or an event into a task (#162): never Shopping. The page says if this one can't be.
  if (!opts.shopping && (item.kind === "event" || (item.project && isMoveProject(item.project)))) {
    row.convertHref = `/board/convert?${query}`;
  }
  const tray = trayActions(row);
  // The title opens the tray when there's an action behind it, more of the write-up to read (#200), or the original email (#198) or file (#199).
  row.trayHref = tray.length > 0 || row.details || row.original || row.originalFile ? `/board/item?${query}&do=${tray.join(",")}` : null;
  return row;
}

/** "Sam's doing it", under the title, in their colour. The island draws the same. */
function Doer(props: { name: string; colour: string; href?: string | null }) {
  const inner = (
    <>
      <span class="dot" aria-hidden="true" style={`background:${props.colour}`}></span>
      {`${props.name}'s doing it`}
    </>
  );
  return props.href ? (
    <a class="doer tap" href={props.href} aria-label={`${props.name}'s doing it. Change who`}>
      {inner}
    </a>
  ) : (
    <span class="doer">{inner}</span>
  );
}

/**
 * One task or event as a row: tick box for tasks, title, details, who, and
 * Confirm/× when it's Proposed. Everything else (I'll do it, Note, Change,
 * Who's it about) is behind the title (#151): without JavaScript it's a link
 * to the item's page of actions; the island opens a tray under the row instead.
 */
export function ItemRow(props: RowOptions & { item: BoardItem; csrf: string }) {
  const { item, csrf, back } = props;
  const row = rowView(item, props);
  return (
    <li id={row.anchor} class={"row" + (row.proposed ? " proposed" : "") + (row.allDay ? " allday" : "")}>
      {item.kind === "task" ? (
        <ActionForm action="complete" item={item} csrf={csrf} back={back} class="tick" label="" ariaLabel={`Done: ${item.title}`} />
      ) : (
        <span class="evmark" aria-hidden="true" style={`background:${row.colour}`}></span>
      )}
      <div class="row-main">
        {row.trayHref ? (
          <a class="title tap" href={row.trayHref}>
            {item.title}
          </a>
        ) : (
          <span class="title">{item.title}</span>
        )}
        {row.meta ? <span class={row.late ? "meta late" : "meta"}>{row.meta}</span> : null}
        {row.doer ? <Doer name={row.doer} colour={row.doerColour} href={row.claimed ? row.claimHref : null} /> : null}
        {row.notes.map((n) => (
          <span class="bnote">Note: {n}</span>
        ))}
      </div>
      {row.who ? (
        <span class="who">
          {(row.whoColours && row.whoColours.length > 1 ? row.whoColours : [row.colour]).map((c, i) => (
            <span key={i} class="dot" aria-hidden="true" style={`background:${c}`}></span>
          ))}
          {row.who}
        </span>
      ) : null}
      {row.confirm ? <ActionForm action="confirm" item={item} csrf={csrf} back={back} class="btn primary" label="Confirm" /> : null}
      {row.dismiss ? (
        <ActionForm action="dismiss" item={item} csrf={csrf} back={back} class="btn icon" label="×" ariaLabel={`Dismiss: ${item.title}`} />
      ) : null}
      {row.delete ? (
        <ActionForm action="delete" item={item} csrf={csrf} back={back} class="btn icon del" label="×" ariaLabel={`Delete: ${item.title}`} />
      ) : null}
    </li>
  );
}

export function List(
  props: RowOptions & {
    items: BoardItem[];
    empty: string;
    csrf: string;
    /** Wrap the list in an "items" island (when the islands bundle is loaded). */
    islands?: boolean;
  },
) {
  if (props.items.length === 0) return <p class="empty">{props.empty}</p>;
  const { items, empty, csrf, islands, ...opts } = props;
  const list = (
    <ul class="rows">
      {items.map((item) => (
        <ItemRow item={item} csrf={csrf} {...opts} />
      ))}
    </ul>
  );
  if (!islands) return list;
  const people = (opts.people ?? []).map((name) => ({ name, colour: personColour(name, opts.settings, opts.nightColours) }));
  const aboutPeople = (opts.aboutNames ?? []).map((name) => ({ name, colour: personColour(name, opts.settings, opts.nightColours) }));
  const island: ItemsProps = { csrf, empty, rows: items.map((item) => rowView(item, opts)), people, aboutPeople, mic: opts.mic };
  return (
    <Island name="items" props={island} enabled>
      {list}
    </Island>
  );
}

/**
 * A mount point for a Preact island: the server HTML inside, and the props
 * as JSON in the script straight after it ("<" escaped, so the JSON can't
 * close the script tag). With islands off, it's just the children.
 */
export function Island(props: { name: string; props: unknown; enabled: boolean; children: Child }) {
  if (!props.enabled) return <>{props.children}</>;
  return (
    <>
      <div data-island={props.name}>{props.children}</div>
      <script type="application/json" dangerouslySetInnerHTML={{ __html: islandJson(props.props) }} />
    </>
  );
}

/**
 * "+ Add" (#152): an add box kept closed under a button at the top of Home,
 * Calendar and Tasks. A plain <details>, so it opens and closes without
 * JavaScript; the board's script focuses the box when it opens and keeps it
 * open across its refreshes. Each page has only the one.
 */
export function AddToggle(props: { children: Child }) {
  return (
    <details id={ADD_TOGGLE_ID} class="addtoggle">
      <summary class="btn primary">+ Add</summary>
      {props.children}
    </details>
  );
}

export function islandJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function House(props: { look: HouseLook }) {
  return raw(props.look.svg);
}

/**
 * The clock hands' angles for a local "HH:MM": the minute hand m × 6°, the
 * hour hand (h % 12) × 30° + m × 0.5°. BOARD_SCRIPT's tick() does the same.
 */
export function handAngles(time: string): { hour: number; minute: number } {
  const [h, m] = time.split(":").map(Number) as [number, number];
  return { hour: (h % 12) * 30 + m * 0.5, minute: m * 6 };
}

/**
 * The analogue clock: 12 marks (longer at 12, 3, 6 and 9), an hour and a
 * minute hand, no second hand, drawn at the render time. BOARD_SCRIPT moves
 * the hands from there; with no JavaScript it shows the render time, and the
 * footer's "Updated" line says how fresh the page is.
 */
function Clock(props: { time: string }) {
  const [h, m] = props.time.split(":").map(Number) as [number, number];
  const { hour, minute } = handAngles(props.time);
  const marks = Array.from({ length: 12 }, (_, i) => i * 30);
  return (
    <svg id="fb-clock" class="dial" width="200" height="200" viewBox="0 0 200 200" role="img" aria-label={`Time ${props.time}`} data-now-min={String(h * 60 + m)}>
      <circle class="face" cx="100" cy="100" r="95" stroke="currentColor" stroke-width="4" />
      {marks.map((deg) => (
        <line
          x1="100"
          y1="10"
          x2="100"
          y2={deg % 90 === 0 ? "34" : "22"}
          stroke="currentColor"
          stroke-width={deg % 90 === 0 ? "7" : "4"}
          stroke-linecap="round"
          transform={`rotate(${deg} 100 100)`}
        />
      ))}
      <line id="fb-hour" x1="100" y1="108" x2="100" y2="52" stroke="currentColor" stroke-width="10" stroke-linecap="round" transform={`rotate(${hour} 100 100)`} />
      <line id="fb-minute" x1="100" y1="112" x2="100" y2="24" stroke="currentColor" stroke-width="6" stroke-linecap="round" transform={`rotate(${minute} 100 100)`} />
      <circle cx="100" cy="100" r="8" fill="currentColor" />
    </svg>
  );
}

/** The house drawing with its moments laid over it: the header's, and the screensaver's (scaled up). */
export function HouseFrame(props: { date: string; night: boolean; touches: Touches; look: HouseLook | null }) {
  // House "off" (#231): the frame keeps the header's shape, with no drawing and no moments.
  if (!props.look) return <div class="house" aria-hidden="true"></div>;
  // MOMENTS_SCRIPT reads these: night allows only the quiet moments; December's smoke is heavier;
  // snow and the balloons join in on their days.
  return (
    <div
      class="house"
      id="fb-house"
      data-night={props.night ? "1" : "0"}
      data-smoke={props.date.slice(5, 7) === "12" ? "heavy" : "light"}
      data-snow={props.touches.snow ? "1" : "0"}
      data-birthday={props.touches.birthday ? "1" : "0"}
    >
      <House look={props.look} />
      <Moments night={props.night} touches={props.touches} look={props.look} />
    </div>
  );
}

function Header(props: { time: string; date: string; dayName: string; night: boolean; touches: Touches; look: HouseLook | null }) {
  return (
    <header class="band">
      <HouseFrame date={props.date} night={props.night} touches={props.touches} look={props.look} />
      <div class="clock">
        <span class="date">
          <span class="day">{props.dayName}</span>
          <span class="dm">{dayMonth(props.date)}</span>
        </span>
        <Clock time={props.time} />
      </div>
    </header>
  );
}

function AttentionStrip(props: { items: AttentionItem[]; settings: BoardSettings; nightColours: boolean }) {
  const n = props.items.length;
  if (n === 0) return null;
  return (
    <div class="strip" role="status" aria-live="polite">
      {props.items.map((a, i) => (
        <a class={`att att-${a.level}${i === 0 ? " on" : ""}`} href={a.href}>
          {a.who ? <span class="dot" aria-hidden="true" style={`background:${personColour(a.who, props.settings, props.nightColours)}`}></span> : null}
          <span class="att-text">{a.text}</span>
          {n > 1 ? <span class="att-count">{`${i + 1} of ${n}`}</span> : null}
        </a>
      ))}
    </div>
  );
}

export function Shell(props: ShellProps) {
  const back = BACK_PATHS[props.tab];
  return (
    <Layout title={props.title} refreshSeconds={60} refreshUrl={props.refreshUrl} refreshOnlyWithoutScript fonts bodyClass={props.nightColours ? "board night" : "board"}>
      <style
        dangerouslySetInnerHTML={{ __html: BOARD_CSS + MOMENTS_CSS + lookCss(props.settings) + (props.motionCheck || props.speedCheck ? MOTION_CHECK_CSS : "") + (props.speedCheck ? SPEED_CHECK_CSS : "") }}
      />
      <div id="fb">
        {/* Stays at the top while the rest scrolls (position: sticky, so the window still does the scrolling). */}
        <div id="fb-top" class="top">
          <Header time={props.time} date={props.date} dayName={props.dayName} night={props.night} touches={touchesFor(props.date, props.settings)} look={props.settings.house} />
          <AttentionStrip items={props.attention} settings={props.settings} nightColours={props.nightColours} />
          <nav class="tabs" aria-label="Board sections">
            {TABS.map((t) => (
              <a class={t.id === props.tab ? "tab on" : "tab"} href={t.href} aria-current={t.id === props.tab ? "page" : undefined}>
                {t.label}
              </a>
            ))}
          </nav>
        </div>
        {props.motionCheck ? <MotionCheck /> : null}
        {props.speedCheck ? <SpeedCheck {...props.speedCheck} /> : null}
        {props.message ? (
          <div class="msg">
            {MESSAGES[props.message] ?? ""}
            {props.undo ? (
              <ActionForm action={props.undo.action} item={{ kind: props.undo.kind ?? "task", id: props.undo.id }} csrf={props.csrf} back={back} class="btn" label="Undo" />
            ) : null}
          </div>
        ) : null}
        {props.unavailable.length ? (
          <div class="warn">Couldn't reach {props.unavailable.join(" or ")} just now, so some items may be missing.</div>
        ) : null}
        <main class="content">{props.children}</main>
        <footer class="foot">
          <span id="fb-updated" class="updated" data-time={props.time}>
            Updated {props.time}
          </span>
          {" · "}
          <a href="/board/screen">{props.screen}</a>
          {" · "}
          <a href="/board/admin">Screens</a>
        </footer>
      </div>
      <script nonce={props.nonce} dangerouslySetInnerHTML={{ __html: BOARD_SCRIPT + MOMENTS_SCRIPT }} />
      {props.motionCheck ? <script nonce={props.nonce} dangerouslySetInnerHTML={{ __html: MOTION_CHECK_SCRIPT }} /> : null}
      {/* Straight before the islands bundle, which it times (#202). */}
      {props.speedCheck && props.islandsSrc ? <script nonce={props.nonce} dangerouslySetInnerHTML={{ __html: SPEED_CHECK_SCRIPT }} /> : null}
      {props.islandsSrc ? <script src={props.islandsSrc} nonce={props.nonce}></script> : null}
    </Layout>
  );
}

/**
 * Anything Chrome 138 runs is fine here (the Elo's Fully Kiosk Browser uses
 * Chrome 138 as its WebView); a test checks nothing newer creeps in. It was
 * written as ES5 for an older browser and still is, which does no harm.
 */
export const BOARD_SCRIPT = `
(function () {
  var loaded = new Date().getTime();
  var STALE_MS = 10 * 60 * 1000;
  // When the service last answered a ping: the footer goes red only when that's old.
  var lastGood = loaded;
  var clock, hourHand, minuteHand, startMin, items, current, updated;

  // Finds the page's moving parts. Run again after a button swaps the page in place.
  function bind() {
    loaded = new Date().getTime();
    clock = document.getElementById("fb-clock");
    hourHand = document.getElementById("fb-hour");
    minuteHand = document.getElementById("fb-minute");
    startMin = clock ? parseInt(clock.getAttribute("data-now-min"), 10) : 0;
    items = document.querySelectorAll ? document.querySelectorAll(".att") : [];
    current = 0;
    updated = document.getElementById("fb-updated");
    padTop();
  }

  // The header, strip and tabs stay at the top (sticky), so a link to a row
  // (the attention strip's) must land below them, not under them. Their
  // height changes with the strip, so it's measured; the CSS has a default.
  function padTop() {
    var top = document.getElementById("fb-top");
    var root = document.documentElement;
    if (!top || !root || !root.style) { return; }
    root.style.scrollPaddingTop = (top.offsetHeight + 16) + "px";
  }
  bind();
  if (window.addEventListener) {
    window.addEventListener("resize", padTop);
    window.addEventListener("load", function () {
      // Fonts may have changed the height; then put a linked row back in view below the tabs.
      padTop();
      var target = window.location.hash && document.getElementById(window.location.hash.slice(1));
      if (target && target.scrollIntoView) { target.scrollIntoView(); }
    });
  }

  // Without the in-place buttons (or if one fails), a button reloads the
  // page; it comes back at the same place rather than the top.
  var y = /[?&]y=(\\d{1,6})(&|$)/.exec(window.location.search);
  // When the script last scrolled the page itself, which isn't someone using it.
  var selfScroll = 0;
  function scrollBack(to) {
    selfScroll = new Date().getTime();
    window.scrollTo(0, to);
  }
  if (y) { scrollBack(parseInt(y[1], 10)); }
  function cleanAddress(url) {
    if (!(window.history && window.history.replaceState)) { return; }
    var a = document.createElement("a");
    a.href = url;
    var search = a.search.replace(/([?&])y=\\d{1,6}(&|$)/, "$1").replace(/[?&]$/, "");
    window.history.replaceState(null, "", a.pathname + search);
  }
  if (y) { cleanAddress(window.location.href); }
  function scrolled() {
    return Math.round(window.pageYOffset || document.documentElement.scrollTop || document.body.scrollTop || 0);
  }

  // ---- Buttons in the background ----
  // A board button is sent without leaving the page; the board that comes
  // back replaces this one in place, so the list doesn't jump. Anything odd
  // (no DOMParser, an error, a sign-in page coming back) falls back to the
  // ordinary form submit, which always works.
  var latest = 0;
  // Requests on their way (buttons and refreshes in place): the regular refresh never goes while there are any.
  var sending = 0;
  var parser = window.DOMParser ? new window.DOMParser() : null;
  function quiet(form) {
    // An island (Preact) sends its own forms; sending here too would add things twice.
    var up = form.parentNode;
    while (up && up.getAttribute) {
      if (up.getAttribute("data-island-mounted") !== null) { return false; }
      up = up.parentNode;
    }
    var action = form.getAttribute("action") || "";
    return parser && (action.indexOf("/board/actions/") === 0 || action === "/board/shopping/add");
  }
  function encode(form) {
    var parts = [];
    for (var i = 0; i < form.elements.length; i++) {
      var el = form.elements[i];
      if (!el.name || el.disabled || el.type === "submit") { continue; }
      parts.push(encodeURIComponent(el.name) + "=" + encodeURIComponent(el.value));
    }
    return parts.join("&");
  }
  function busy(form, on) {
    var buttons = form.querySelectorAll ? form.querySelectorAll("button") : [];
    for (var i = 0; i < buttons.length; i++) { buttons[i].disabled = on; }
    form.className = on ? (form.className + " busy") : form.className.replace(/ busy/g, "");
  }
  function send(form) {
    var seq = ++latest;
    var xhr = new XMLHttpRequest();
    var finished = false;
    function done() {
      finished = true;
      sending--;
    }
    function fallBack() {
      if (finished) { return; }
      done();
      busy(form, false);
      form.submit();
    }
    busy(form, true);
    sending++;
    xhr.open("POST", form.getAttribute("action"), true);
    xhr.setRequestHeader("Content-Type", "application/x-www-form-urlencoded");
    xhr.timeout = 20000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || finished) { return; }
      if (xhr.status !== 200) { fallBack(); return; }
      var doc = null;
      try { doc = parser.parseFromString(xhr.responseText, "text/html"); } catch (err) { doc = null; }
      var fresh = doc && doc.getElementById("fb");
      var page = document.getElementById("fb");
      if (!fresh || !page) { fallBack(); return; }
      done();
      // A newer button's answer may already be on the way; only the last one counts.
      if (seq !== latest) { return; }
      swapIn(page, fresh);
      if (xhr.responseURL) { cleanAddress(xhr.responseURL); }
    };
    xhr.ontimeout = fallBack;
    xhr.onerror = fallBack;
    xhr.send(encode(form));
  }
  // Half-typed words in Home's "Say or type what to add" box.
  function draft() {
    var box = document.getElementById("${DRAFT_ID}");
    return box && box.value ? box.value : "";
  }
  // The "+ Add" on Home, Calendar or Tasks (#152), if it's on the page.
  function addToggle() {
    return document.getElementById("${ADD_TOGGLE_ID}");
  }
  // Puts a fresh board in place of this one, at the same scroll position,
  // with anything half-typed in the add box still there (and the box open).
  function swapIn(page, fresh) {
    var top = scrolled();
    var words = draft();
    var toggle = addToggle();
    var opened = Boolean(toggle && toggle.open);
    var later = document.getElementById("${LATER_ID}");
    var laterOpen = later ? later.open : null;
    put(page, fresh);
    var box = words ? document.getElementById("${DRAFT_ID}") : null;
    if (box) { box.value = words; }
    toggle = addToggle();
    if (toggle && (opened || words)) { toggle.open = true; }
    // "Later this week" stays as the person left it, open or closed.
    later = document.getElementById("${LATER_ID}");
    if (later && laterOpen !== null) { later.open = laterOpen; }
    scrollBack(top);
  }
  // The fresh board in place of this one, with its islands and moving parts.
  function put(page, fresh) {
    var islands = window.fbIslands;
    if (islands) { try { islands.unmount(page); } catch (err) {} }
    page.innerHTML = fresh.innerHTML;
    bind();
    if (islands) { try { islands.mount(page); } catch (err) {} }
  }
  // Fetches this tab again (or \`address\`, which then goes in the address
  // bar) and swaps it in place: the islands ask for this after a Confirm or
  // a change. If anything goes wrong it does nothing: the regular refresh
  // catches up.
  function refresh(address) {
    if (!parser) { return; }
    var seq = ++latest;
    var url = address || window.location.pathname + window.location.search;
    var xhr = new XMLHttpRequest();
    var finished = false;
    function done() {
      if (finished) { return false; }
      finished = true;
      sending--;
      return true;
    }
    sending++;
    xhr.open("GET", url, true);
    xhr.timeout = 20000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || !done() || xhr.status !== 200 || seq !== latest) { return; }
      var doc = null;
      try { doc = parser.parseFromString(xhr.responseText, "text/html"); } catch (err) { doc = null; }
      var fresh = doc && doc.getElementById("fb");
      var page = document.getElementById("fb");
      if (!fresh || !page) { return; }
      swapIn(page, fresh);
      if (address && window.history && window.history.replaceState) { window.history.replaceState(null, "", address); }
    };
    xhr.ontimeout = done;
    xhr.onerror = done;
    xhr.send();
  }
  // A whole-page load of \`url\`. Kept on fbBoard so the tests can watch it.
  function load(url) {
    if (url === window.location.pathname + window.location.search) { window.location.reload(); } else { window.location.replace(url); }
  }
  // Following a link the ordinary way. Kept on fbBoard so the tests can watch it.
  function visit(url) {
    window.location.href = url;
  }
  window.fbBoard = { refresh: refresh, load: load, visit: visit };

  // ---- Tabs and calendar days in place ----
  // Tapping a tab, or a day on the calendar, fetches that page and puts it
  // in place of this one, as a button's answer is: no blank page between,
  // and the clock, header and tabs stay where they are. The tapped tab is
  // chosen at once. Anything odd (an old browser, an error, a sign-in page
  // coming back) loads the page the ordinary way, which always works.
  var TAB_PATHS = ${JSON.stringify(TABS.map((t) => t.href))};
  function reduced() {
    return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }
  function linkTo(link, e) {
    if (!parser || !window.history || !window.history.pushState) { return false; }
    if (e.button || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) { return false; }
    if (link.target && link.target !== "_self") { return false; }
    return link.origin === window.location.origin && TAB_PATHS.indexOf(link.pathname) >= 0;
  }
  // Brings the row or section named after "#" into view below the tabs: gently, on the same tab (a calendar day, #208).
  function show(hash, gently) {
    var target = hash && document.getElementById(hash.slice(1));
    if (!target) { return false; }
    if (gently && !reduced()) { target.scrollIntoView({ behavior: "smooth", block: "start" }); } else { target.scrollIntoView(); }
    return true;
  }
  function choose(link) {
    if (!link.classList || !link.classList.contains("tab")) { return; }
    var tabs = document.querySelectorAll("#fb .tab");
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle("on", tabs[i] === link);
      if (tabs[i] === link) { tabs[i].setAttribute("aria-current", "page"); } else { tabs[i].removeAttribute("aria-current"); }
    }
  }
  // Goes to \`url\` (a tab, perhaps with ?day= and a #), in place. \`push\` adds it to the history, as a link would.
  function go(url, push) {
    var nav = window.fbNav;
    var a = document.createElement("a");
    a.href = url;
    var address = a.pathname + a.search;
    var sameTab = a.pathname === window.location.pathname;
    function fallBack() {
      if (seq === latest) { window.fbBoard.visit(url); }
    }
    var seq = ++latest;
    var xhr = new XMLHttpRequest();
    var finished = false;
    function done() {
      if (finished) { return false; }
      finished = true;
      sending--;
      return true;
    }
    sending++;
    if (nav) { nav.going(null); }
    xhr.open("GET", address, true);
    xhr.timeout = 20000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || !done()) { return; }
      if (seq !== latest) { return; }
      if (nav) { nav.stop(); }
      var doc = null;
      try { doc = xhr.status === 200 ? parser.parseFromString(xhr.responseText, "text/html") : null; } catch (err) { doc = null; }
      var fresh = doc && doc.getElementById("fb");
      var page = document.getElementById("fb");
      // Signed out, or not a board tab after all: the ordinary way.
      if (!fresh || !page) { fallBack(); return; }
      var top = scrolled();
      function swap() {
        put(page, fresh);
        if (doc.title) { document.title = doc.title; }
        if (doc.body) { document.body.className = doc.body.className; }
        if (push) { window.history.pushState(null, "", address + a.hash); }
        // The same tab stays where it was, then moves gently to the day; another tab starts at its top.
        if (sameTab) { scrollBack(top); } else if (!show(a.hash, false)) { scrollBack(0); }
      }
      if (!sameTab && document.startViewTransition && !reduced()) { document.startViewTransition(swap); } else { swap(); }
      if (sameTab) { show(a.hash, true); }
    };
    xhr.ontimeout = function () { if (done()) { fallBack(); } };
    xhr.onerror = function () { if (done()) { fallBack(); } };
    xhr.send();
  }
  if (document.addEventListener) {
    // Caught on the way down, before the tap feedback's own listener, which then leaves it alone.
    document.addEventListener("click", function (e) {
      var link = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      if (!link || e.defaultPrevented) { return; }
      var here = window.location.pathname + window.location.search;
      // A "#" on this page, such as "Back to the four weeks" (#208): there gently.
      if (link.origin === window.location.origin && link.pathname + link.search === here && link.hash) {
        if (show(link.hash, true)) {
          e.preventDefault();
          if (window.history && window.history.replaceState) { window.history.replaceState(null, "", here + link.hash); }
        }
        return;
      }
      if (!linkTo(link, e)) { return; }
      e.preventDefault();
      choose(link);
      if (link.classList) { link.classList.add("going"); }
      go(link.href, true);
    }, true);
    window.addEventListener("popstate", function () {
      if (TAB_PATHS.indexOf(window.location.pathname) >= 0) { go(window.location.href, false); } else { window.location.reload(); }
    });
  }
  // Tapping "+ Add" puts the cursor in the box, ready to type (#152).
  // "toggle" doesn't bubble, so it's caught on the way down.
  if (document.addEventListener) {
    document.addEventListener("toggle", function (e) {
      var toggle = e.target;
      if (!toggle || toggle.id !== "${ADD_TOGGLE_ID}" || !toggle.open) { return; }
      var box = document.getElementById("${DRAFT_ID}");
      if (box && box.focus) { box.focus(); }
    }, true);
  }
  if (document.addEventListener) {
    document.addEventListener("submit", function (e) {
      var form = e.target;
      if (!form || !form.elements) { return; }
      if (form.elements.y) { form.elements.y.value = String(scrolled()); }
      if (!quiet(form)) { return; }
      e.preventDefault();
      send(form);
    }, true);
  }

  function pad(n) { return (n < 10 ? "0" : "") + n; }

  // Moves the clock's hands on from the time the page was made.
  function tick() {
    if (!clock || !hourHand || !minuteHand) { return; }
    var mins = (startMin + Math.floor((new Date().getTime() - loaded) / 60000)) % 1440;
    var h = Math.floor(mins / 60);
    var m = mins % 60;
    hourHand.setAttribute("transform", "rotate(" + ((h % 12) * 30 + m * 0.5) + " 100 100)");
    minuteHand.setAttribute("transform", "rotate(" + (m * 6) + " 100 100)");
    clock.setAttribute("aria-label", "Time " + pad(h) + ":" + pad(m));
  }
  setInterval(tick, 15000);

  setInterval(function () {
    if (items.length < 2) { return; }
    items[current].className = items[current].className.replace(" on", "");
    current = (current + 1) % items.length;
    items[current].className = items[current].className + " on";
  }, 8000);

  // ---- The regular refresh (#124) ----
  // Every minute the board asks the service if it's there, and if so it
  // loads itself again; but not while someone is using it. A touch, scroll
  // or key press holds it until IDLE_MS with no input, and so does anything
  // half-done (see inUse). After REFRESH_LIMIT_MS with no input it goes
  // anyway, in place, so the add box's words come too; but never through
  // what mustWait lists. A held refresh goes as soon as the hold ends.
  var IDLE_MS = ${IDLE_MS};
  var LIMIT_MS = ${REFRESH_LIMIT_MS};
  var INPUT_KEY = "fb-input";
  var store = null;
  try { store = window.sessionStorage; } catch (err) { store = null; }
  // The last input, kept across page loads: tapping a tab is using the board too.
  var lastInput = 0;
  try { lastInput = parseInt((store && store.getItem(INPUT_KEY)) || "0", 10) || 0; } catch (err) { lastInput = 0; }
  function used(e) {
    var now = new Date().getTime();
    if (e && e.type === "scroll" && now - selfScroll < 1000) { return; }
    lastInput = now;
    try { if (store) { store.setItem(INPUT_KEY, String(now)); } } catch (err) {}
    // The hold may have ended for good (a box closed by this tap): look again shortly.
    setTimeout(due, 0);
  }
  var INPUT = ${JSON.stringify(INPUT_EVENTS)};
  if (document.addEventListener) {
    for (var e = 0; e < INPUT.length; e++) { document.addEventListener(INPUT[e], used, { capture: true, passive: true }); }
  }

  function typing() {
    var el = document.activeElement;
    return el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA");
  }
  // Words in a box that a refresh would lose (the add box's are carried over).
  function typedAway() {
    var boxes = document.querySelectorAll("textarea, input[type=text], input:not([type])");
    for (var i = 0; i < boxes.length; i++) {
      if (boxes[i].id !== "${DRAFT_ID}" && boxes[i].value) { return true; }
    }
    return false;
  }
  // Never refreshed through, however long: a request on its way, the mic
  // recording or showing "Heard:", or typed words the refresh would lose.
  function mustWait() {
    var islands = window.fbIslands;
    if (sending > 0) { return true; }
    if (islands && islands.pending && islands.pending() > 0) { return true; }
    if (document.querySelector(".micbox")) { return true; }
    return typedAway();
  }
  // Waited for, until LIMIT_MS with no input: recent input, a focused text
  // box or words in the add box, a note box, picker or Change preview open,
  // the add box's "Loo roll → Shopping" line, or a header moment.
  function inUse(now) {
    var islands = window.fbIslands;
    if (now - lastInput < IDLE_MS) { return true; }
    if (typing() || draft()) { return true; }
    if (islands && islands.busy && islands.busy()) { return true; }
    if (document.querySelector(".notebox, .picker, .tray")) { return true; }
    return !!(window.fbMoments && window.fbMoments.busy());
  }

  // This tab's address without ?inbox=all: a refresh brings the Inbox back to its first few rows.
  function folded() {
    var search = window.location.search.replace(/([?&])inbox=all(&|$)/, "$1").replace(/[?&]$/, "");
    return window.location.pathname + search;
  }
  var wanted = false;
  function due() {
    if (!wanted || mustWait()) { return; }
    var now = new Date().getTime();
    if (!inUse(now)) {
      wanted = false;
      window.fbBoard.load(folded());
    } else if (now - lastInput >= LIMIT_MS) {
      wanted = false;
      refresh(folded());
    }
  }

  function markStale() {
    if (!updated) { return; }
    if (new Date().getTime() - lastGood > STALE_MS) {
      updated.className = "updated stale";
      updated.textContent = "Not updated since " + updated.getAttribute("data-time");
    }
  }
  function markFresh() {
    lastGood = new Date().getTime();
    if (updated && updated.className.indexOf("stale") >= 0) {
      updated.className = "updated";
      updated.textContent = "Updated " + updated.getAttribute("data-time");
    }
  }

  // Asked every minute, held or not, so the footer knows whether the service is there.
  function ping() {
    var xhr = new XMLHttpRequest();
    var finished = false;
    xhr.open("GET", "/board/ping?t=" + new Date().getTime(), true);
    xhr.timeout = 10000;
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || finished) { return; }
      finished = true;
      if (xhr.status >= 200 && xhr.status < 400) {
        markFresh();
        wanted = true;
        due();
      } else {
        markStale();
      }
    };
    xhr.ontimeout = function () {
      if (!finished) { finished = true; markStale(); }
    };
    xhr.send();
  }
  setInterval(ping, 60000);
  setInterval(due, 1000);
  setInterval(markStale, 30000);
})();
`;

/**
 * The Inbox labels' colours, day and night: amber for rows that need a
 * person, green for New, blue for Changed. Each pair is at least 4.5:1
 * (a test checks).
 */
export const INBOX_LABEL_COLOURS = {
  amber: { day: { fg: "#7A3412", bg: "#FBEBDD" }, night: { fg: "#F7B98A", bg: "#3A2618" } },
  green: { day: { fg: "#1E5A3C", bg: "#E4EEE8" }, night: { fg: "#8FD1AE", bg: "#183326" } },
  blue: { day: { fg: "#1D4E89", bg: "#E3ECF7" }, night: { fg: "#9CC3F0", bg: "#1A2A3D" } },
} as const;

const inboxLabelCss = (Object.entries(INBOX_LABEL_COLOURS) as [string, (typeof INBOX_LABEL_COLOURS)["amber"]][])
  .map(([tone, c]) => `  .ilabel-${tone} { color: ${c.day.fg}; background: ${c.day.bg}; }\n  .night .ilabel-${tone} { color: ${c.night.fg}; background: ${c.night.bg}; }`)
  .join("\n");

/** The default (green) palette's colours: the CSS's starting values, which lookCss overrides per board (#231). */
export const HEADER = {
  green: PALETTES.green.base,
  gold: PALETTES.green.accent,
  text: PALETTES.green.text,
  /** The black wash's opacity over the base at night. */
  nightShade: NIGHT_SHADE,
} as const;

/** The header palette as CSS variables (#231), for the board and the screensaver. */
export function paletteCss(name: PaletteName): string {
  const p = PALETTES[name] ?? PALETTES.green;
  return `\n  body.board, body.saver { --header-green: ${p.base}; --header-gold: ${p.accent}; --header-text: ${p.text}; }\n`;
}

/** The parts of the page's CSS that depend on the family's settings: the palette, and where the moments sit on their house. */
export function lookCss(settings: Pick<BoardSettings, "palette" | "house">): string {
  return paletteCss(settings.palette) + (settings.house ? momentsPlaceCss(settings.house) : "");
}

/**
 * Portrait 1080 x 1920, but fluid so it also works in a desktop browser.
 * Nothing newer than Chrome 138 (the Elo) without a fallback. Container
 * queries, :has(), dvh/svh units and CSS nesting are all fine.
 */
export const BOARD_CSS = `
  body.board { --header-green: ${HEADER.green}; --header-gold: ${HEADER.gold}; --header-text: ${HEADER.text}; background: #F3F0E8; color: #1B1F1C; font-size: 24px; }
  body.board.night { background: #121A16; color: #EAE6DA; }
  #fb { max-width: 1080px; margin: 0 auto; }
  /* The header, strip and tabs stay put; the window still scrolls (BOARD_SCRIPT relies on that). */
  .top { position: sticky; top: 0; z-index: 20; background: #F3F0E8; padding-bottom: 12px; }
  .night .top { background: #121A16; }
  /* A linked row lands below the top block. BOARD_SCRIPT sets the exact height; this covers no JavaScript. */
  html { scroll-padding-top: 510px; }
  a { color: inherit; }

  .band { display: -webkit-box; display: -webkit-flex; display: flex; -webkit-box-pack: justify; -webkit-justify-content: space-between; justify-content: space-between; -webkit-box-align: center; -webkit-align-items: center; align-items: center; padding: 16px 40px; background: var(--header-green); color: var(--header-text); }
  /* Night: the same green under a black wash (no color-mix() before Chrome 111). */
  .night .band { background: linear-gradient(rgba(0, 0, 0, ${HEADER.nightShade}), rgba(0, 0, 0, ${HEADER.nightShade})), var(--header-green); }
  .house { position: relative; color: var(--header-gold); width: 420px; height: 224px; overflow: hidden; display: -webkit-box; display: -webkit-flex; display: flex; -webkit-box-align: end; -webkit-align-items: flex-end; align-items: flex-end; }
  .house-svg { display: block; max-width: 100%; height: auto; }
  .clock { display: flex; align-items: center; text-align: right; }
  .clock .date { display: block; font-size: 34px; font-weight: 700; line-height: 1.2; margin-right: 28px; }
  .clock .date .day, .clock .date .dm { display: block; }
  .dial { display: block; width: 200px; height: 200px; color: var(--header-gold); }
  .dial .face { fill: #36493D; }
  .night .dial .face { fill: #16201B; }

  /* Every item sits in the same grid cell, so the strip is as tall as its tallest item and doesn't jump as they fade (no script needed). */
  .strip { display: grid; margin: 16px 40px 0; }
  .att { grid-area: 1 / 1; min-height: 88px; box-sizing: border-box; padding: 10px 28px; border-radius: 20px; text-decoration: none; display: -webkit-box; display: -webkit-flex; display: flex; -webkit-box-align: center; -webkit-align-items: center; align-items: center; font-size: 30px; font-weight: 700; visibility: hidden; opacity: 0; -webkit-transition: opacity .6s, visibility .6s; transition: opacity .6s, visibility .6s; }
  .att.on { visibility: visible; opacity: 1; }
  form.busy { opacity: .45; }
  .att-amber { background: #FBEBDD; color: #7A3412; border: 3px solid #C25A1C; }
  .att-red { background: #B42318; color: #FFFFFF; border: 3px solid #B42318; }
  .att .dot { -webkit-box-flex: 0; -webkit-flex: none; flex: none; margin-right: 16px; border: 2px solid #FFFFFF; }
  /* Up to two lines, then "…". */
  .att-text { -webkit-box-flex: 1; -webkit-flex: 1; flex: 1; min-width: 0; line-height: 1.2; overflow: hidden; overflow-wrap: break-word; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
  .att-count { margin-left: 16px; font-size: 22px; font-weight: 500; }

  .tabs { display: -webkit-box; display: -webkit-flex; display: flex; margin: 16px 40px 0; }
  .tab { -webkit-box-flex: 1; -webkit-flex: 1; flex: 1; margin-right: 10px; min-height: 80px; border-radius: 20px; border: 2px solid #E2DED3; background: #FFFFFF; font-size: 26px; font-weight: 700; text-decoration: none; display: -webkit-box; display: -webkit-flex; display: flex; -webkit-box-align: center; -webkit-align-items: center; align-items: center; -webkit-box-pack: center; -webkit-justify-content: center; justify-content: center; }
  .tab:last-child { margin-right: 0; }
  .tab.on { background: var(--header-green); border-color: var(--header-green); color: var(--header-text); }
  .night .tab { background: #1A2420; border-color: #2C3833; }
  .night .tab.on { background: #2E5B45; border-color: #2E5B45; }
  /* No browser tap highlight (Android's blue flash) on anything: every control shows the board's own pressed style instead (#141). */
  * { -webkit-tap-highlight-color: transparent; }
  .tab:active { background: #E6EEE8; }
  .tab.on:active { background: var(--header-green); }
  .night .tab:active { background: #24322B; }
  .night .tab.on:active { background: #2E5B45; }
  .tab:focus-visible, .btn:focus-visible, .tick:focus-visible, .doer.tap:focus-visible, .title.tap:focus-visible, a.week-row:focus-visible { outline: 3px solid #2E5B45; outline-offset: 2px; }
  .night .tab:focus-visible, .night .btn:focus-visible, .night .tick:focus-visible, .night .doer.tap:focus-visible, .night .title.tap:focus-visible, .night a.week-row:focus-visible { outline-color: #7CC4A0; }

  .msg, .warn { margin: 16px 40px 0; padding: 14px 20px; border-radius: 16px; font-size: 22px; }
  .msg { background: #E4EEE8; }
  .warn { background: #FBEBDD; color: #7A3412; }
  .night .msg { background: #1D2E26; }
  .content { padding: 24px 40px; }
  .panel { background: #FFFFFF; border: 1px solid #E2DED3; border-radius: 24px; padding: 20px 28px; margin-bottom: 24px; }
  .night .panel { background: #1A2420; border-color: #2C3833; }
  .panel h2 { margin: 0 0 8px; font-size: 32px; }
  .listhead { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; margin: 0 0 8px; }
  .listhead h2 { margin: 0; }
  .listhead .btn { margin: 0; }
  .panel h3 { margin: 14px 0 2px; font-size: 24px; }
  .group-tomorrow { background: #FBEBDD; border-radius: 18px; padding: 10px 18px 4px; margin-top: 8px; }
  .group-tomorrow h3 { color: #9C3F18; margin-top: 4px; }
  .night .group-tomorrow { background: #2E2219; }
  .night .group-tomorrow h3 { color: #F2A06D; }
  .empty { color: #5A5F58; margin: 6px 0 10px; }
  .night .empty { color: #A9B0A6; }

  .rows { list-style: none; margin: 0; padding: 0; }
  .row { display: -webkit-box; display: -webkit-flex; display: flex; -webkit-box-align: center; -webkit-align-items: center; align-items: center; padding: 10px 0; border-bottom: 1px solid #E2DED3; }
  .row:last-child { border-bottom: none; }
  .night .row { border-color: #2C3833; }
  .row.proposed .title { font-style: italic; }
  .row-main { -webkit-box-flex: 1; -webkit-flex: 1; flex: 1; min-width: 0; margin: 0 14px; }
  .title { display: block; font-size: 25px; font-weight: 500; }
  /* The title opens the row's tray of actions, or their page without JavaScript (#151). */
  .title.tap { width: 100%; min-height: 44px; margin: 0; padding: 4px 0; border: 0; border-radius: 8px; background: none; color: inherit; font-family: inherit; text-align: left; text-decoration: none; cursor: pointer; }
  .title.tap:active, .title.tap[aria-expanded="true"] { background: #E6EEE8; }
  .night .title.tap:active, .night .title.tap[aria-expanded="true"] { background: #24322B; }
  .meta { display: block; font-size: 18px; color: #5A5F58; }
  .night .meta { color: #A9B0A6; }
  .meta.late { color: #B42318; }
  .night .meta.late { color: #FF8A7A; }
  .doer { display: block; font-size: 18px; font-weight: 700; }
  .doer.tap { background: none; border: 0; font: inherit; font-size: 18px; font-weight: 700; text-align: left; cursor: pointer; }
  a.doer.tap, button.doer.tap { color: inherit; text-decoration: underline; text-decoration-style: dotted; text-underline-offset: 3px; min-height: 44px; padding: 8px 0; }
  .who { font-size: 18px; font-weight: 700; white-space: nowrap; margin-right: 10px; }
  .dot { display: inline-block; width: 12px; height: 12px; border-radius: 50%; margin-right: 8px; vertical-align: middle; }
  .evmark { display: inline-block; width: 8px; height: 48px; border-radius: 4px; }
  form.inline { display: inline; margin: 0; }
  .tick { width: 56px; height: 56px; border-radius: 14px; border: 2px solid #8A867B; background: #FFFFFF; cursor: pointer; }
  .night .tick { background: #1A2420; border-color: #6E776F; }
  .btn { min-height: 56px; min-width: 56px; padding: 0 20px; margin-left: 8px; border-radius: 14px; border: 2px solid #2E5B45; background: transparent; color: inherit; font-size: 20px; font-weight: 700; cursor: pointer; }
  .btn.primary { background: #2E5B45; color: #FFFFFF; }
  .btn.icon { padding: 0; font-size: 28px; border-color: #E2DED3; }
  a.btn { display: inline-block; line-height: 52px; text-decoration: none; vertical-align: middle; }
  .btn.link { font-size: 18px; border-color: #E2DED3; }
  .night .btn.link, .night .btn.icon { border-color: #2C3833; }
  .btn:active, .tick:active { background: #E6EEE8; }
  .night .btn:active, .night .tick:active { background: #24322B; }
  .btn[aria-pressed="true"] { background: var(--header-green); border-color: var(--header-green); color: var(--header-text); }
  .night .btn[aria-pressed="true"] { background: #2E5B45; border-color: #2E5B45; }
  .btn.primary:active, .btn[aria-pressed="true"]:active { background: var(--header-green); }
  .night .btn.primary:active, .night .btn[aria-pressed="true"]:active { background: #2E5B45; }
  .btn.del { margin-left: 16px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .bnote { display: block; font-size: 18px; margin-top: 4px; padding-left: 10px; border-left: 3px solid #D2BC83; }
  .addbar { display: -webkit-box; display: -webkit-flex; display: flex; margin: 0 0 12px; }
  .addbar input { -webkit-box-flex: 1; -webkit-flex: 1; flex: 1; min-width: 0; font-size: 26px; padding: 12px 16px; border-radius: 14px; border: 2px solid #8A867B; font-family: inherit; }
  .addtoggle { margin: 0 0 16px; }
  .bought > .btn { margin: 16px 0 0; }
  .whofilter { display: -webkit-box; display: -webkit-flex; display: flex; -webkit-flex-wrap: wrap; flex-wrap: wrap; margin: 0 0 14px; }
  .whofilter .btn { margin: 0 10px 10px 0; }
  .addrow { position: relative; }
  .addrow > .whofilter { position: absolute; top: 0; right: 0; -webkit-flex-wrap: nowrap; flex-wrap: nowrap; margin: 0; }
  .addrow > .whofilter .btn { margin: 0 0 0 10px; }
  .addtoggle[open] ~ .whofilter { display: none; }
  .bought.open { margin: 24px -12px 0; padding: 4px 16px 8px; border-top: 4px solid #D9D3C4; border-radius: 0 0 16px 16px; background: #F6F3EC; }
  .night .bought.open { border-color: #3A4842; background: #141C19; }
  .bought-head { display: -webkit-box; display: -webkit-flex; display: flex; -webkit-box-align: center; -webkit-align-items: center; align-items: center; -webkit-box-pack: justify; -webkit-justify-content: space-between; justify-content: space-between; margin-top: 12px; }
  .bought-head h3 { margin: 0; }
  .bought.open .row:last-child { border-bottom: 0; }
  .addtoggle > summary { display: -webkit-inline-box; display: -webkit-inline-flex; display: inline-flex; -webkit-box-align: center; -webkit-align-items: center; align-items: center; margin: 0; font-size: 24px; list-style: none; -webkit-user-select: none; user-select: none; }
  .addtoggle > summary::-webkit-details-marker { display: none; }
  .addtoggle[open] > summary { margin-bottom: 12px; }
  .addtext { padding-top: 14px; padding-bottom: 14px; }
  .addtext .addbar { -webkit-flex-wrap: wrap; flex-wrap: wrap; margin: 0; }
  .addlabel { width: 100%; font-size: 22px; font-weight: 700; margin: 0 0 8px; }
  .addtext .island-root { width: 100%; }
  .addmsg { width: 100%; color: #9B1C1C; }
  .night .addmsg { color: #F2A7A7; }
  .addline { width: 100%; list-style: none; padding: 0; margin: 10px 0 0; font-size: 22px; font-weight: 700; color: #2E5B45; opacity: 1; -webkit-transition: opacity 1s; transition: opacity 1s; }
  .night .addline { color: #8FD1AE; }
  .addline li { padding: 2px 0; }
  .addline.fade { opacity: 0; }
  .btn.mic.on { background: #9B1C1C; border-color: #9B1C1C; color: #FFFFFF; }
  .micbox { display: -webkit-box; display: -webkit-flex; display: flex; -webkit-flex-wrap: wrap; flex-wrap: wrap; -webkit-align-items: center; align-items: center; width: 100%; margin: 10px 0 0; font-size: 22px; }
  .micbox.heard input { -webkit-box-flex: 1; -webkit-flex: 1; flex: 1; min-width: 0; font-size: 26px; padding: 12px 16px; border-radius: 14px; border: 2px solid #2E5B45; font-family: inherit; }
  .micdot { display: inline-block; width: 16px; height: 16px; margin-right: 10px; border-radius: 50%; background: #9B1C1C; }
  .more { display: inline-block; margin-top: 10px; padding: 12px 18px; border: 2px dashed #8A867B; border-radius: 999px; font-size: 20px; font-weight: 700; text-decoration: none; }

  .week-row { display: -webkit-box; display: -webkit-flex; display: flex; -webkit-box-align: center; -webkit-align-items: center; align-items: center; padding: 10px 0; border-bottom: 1px solid #E2DED3; }
  .night .week-row { border-color: #2C3833; }
  .week-row:last-child { border-bottom: none; }
  a.week-row { text-decoration: none; min-height: 44px; }
  .later > summary { display: -webkit-box; display: -webkit-flex; display: flex; -webkit-flex-wrap: wrap; flex-wrap: wrap; -webkit-box-align: center; -webkit-align-items: center; align-items: center; gap: 8px 16px; min-height: 56px; margin-top: 8px; padding: 8px 16px; border-radius: 14px; background: #ECE8DE; font-size: 24px; list-style: none; cursor: pointer; -webkit-user-select: none; user-select: none; }
  .later > summary::-webkit-details-marker { display: none; }
  .later > summary::before { content: "▸"; font-size: 22px; }
  .later[open] > summary::before { content: "▾"; }
  .later > summary:active { background: #E6EEE8; }
  .later > summary:focus-visible { outline: 3px solid #2E5B45; outline-offset: 2px; }
  .later[open] > summary { margin-bottom: 4px; }
  .later-head { font-weight: 800; }
  .later-days { display: -webkit-box; display: -webkit-flex; display: flex; -webkit-flex-wrap: wrap; flex-wrap: wrap; gap: 6px 14px; color: #5A5A50; }
  .later-day { white-space: nowrap; font-weight: 700; }
  .later-n { display: inline-block; min-width: 30px; margin-left: 6px; padding: 0 8px; border-radius: 15px; background: #FFFFFF; color: #2E5B45; font-size: 20px; line-height: 30px; text-align: center; }
  .night .later-n { background: #1A2420; color: #7CC4A0; }
  .night .later > summary { background: #24302A; }
  .night .later > summary:active { background: #24322B; }
  .night .later-days { color: #B5B5A8; }
  a.week-row:active { background: #E6EEE8; }
  .night a.week-row:active { background: #24322B; }
  .badge { width: 126px; padding: 6px 0; margin-right: 16px; border-radius: 999px; text-align: center; font-size: 18px; font-weight: 700; background: #ECE8DE; }
  .badge.today { background: #2E5B45; color: #FFFFFF; }
  .badge.tomorrow { background: #FBEBDD; color: #9C3F18; }
  .night .badge { background: #24302A; }
  .wtime { width: 96px; font-size: 20px; font-weight: 700; color: #5A5F58; }
  .night .wtime { color: #A9B0A6; }
  .wtitle { -webkit-box-flex: 1; -webkit-flex: 1; flex: 1; min-width: 0; font-size: 24px; }

  .calnav { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; margin: 0 0 12px; }
  .calnav .btn { margin-left: 0; }
  .calhead { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 8px 16px; margin: 0 0 8px; }
  .calhead h2 { margin: 0; align-self: center; }
  .calactions { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: flex-end; gap: 10px; }
  .calactions .btn { margin: 0; }
  .gotoday { display: flex; flex-direction: column; align-items: flex-end; }
  .gotoday > summary { display: inline-flex; align-items: center; list-style: none; user-select: none; }
  .gotoday > summary::-webkit-details-marker { display: none; }
  .gotoday[open] > summary { margin-bottom: 10px; }
  .goto { display: flex; align-items: center; gap: 10px; margin: 0; font-size: 20px; font-weight: 700; }
  .goto input { min-height: 56px; box-sizing: border-box; padding: 0 10px; border-radius: 12px; border: 2px solid #8A867B; background: #FFFFFF; color: inherit; font-size: 22px; font-family: inherit; }
  .night .goto input { background: #1A2420; border-color: #5A5F58; color-scheme: dark; }
  .goto input:focus-visible { outline: 3px solid #2E5B45; outline-offset: 2px; }
  .night .goto input:focus-visible { outline-color: #7CC4A0; }
  .grid { display: -webkit-box; display: -webkit-flex; display: flex; -webkit-flex-wrap: wrap; flex-wrap: wrap; }
  .gh, .cell { width: 14.2857%; box-sizing: border-box; }
  .gh { text-align: center; font-size: 17px; font-weight: 700; color: #5A5F58; padding: 4px 0; }
  .night .gh { color: #A9B0A6; }
  .cell { min-height: 150px; padding: 6px; border: 1px solid #E2DED3; text-decoration: none; overflow: hidden; display: block; }
  .night .cell { border-color: #2C3833; }
  .cell.past { opacity: .55; }
  .cell.today { border: 3px solid #2E5B45; }
  .night .cell.today { border-color: #7CC4A0; }
  .cell.sel { background: #E4EEE8; }
  .night .cell.sel { background: #1D2E26; }
  .num { display: block; font-size: 22px; font-weight: 700; }
  .cev { display: block; font-size: 15px; line-height: 1.3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border-left: 4px solid #5A5F58; padding-left: 4px; margin-top: 3px; }
  .cmore { display: block; font-size: 14px; font-weight: 700; margin-top: 2px; }
  .cev.allday { border-left-width: 6px; border-radius: 0 4px 4px 0; padding: 1px 4px; font-weight: 700; }
  .day + .day { margin-top: 20px; padding-top: 16px; border-top: 2px solid #E2DED3; }
  .night .day + .day { border-color: #2C3833; }
  .panel .day-head { margin: 0 0 4px; padding: 8px 16px; border-radius: 12px; font-size: 26px; font-weight: 800; background: #ECE8DE; }
  .night .panel .day-head { background: #24302A; }
  .panel .day.today .day-head { background: #2E5B45; color: #FFFFFF; }
  .panel .day.tomorrow .day-head { background: #FBEBDD; color: #9C3F18; }
  .night .panel .day.tomorrow .day-head { background: #2E2219; color: #F2A06D; }
  .row.allday { background: #F1EEE4; border-radius: 12px; padding-left: 8px; padding-right: 8px; }
  .night .row.allday { background: #222D28; }
  .row.allday .evmark { width: 12px; }
  .row.allday .meta { font-weight: 700; color: inherit; }

  .shop .title { font-size: 30px; }

  .island-root .row { display: block; padding: 0; position: relative; overflow: hidden; touch-action: pan-y; }
  .row-slide { display: flex; flex-wrap: wrap; align-items: center; padding: 10px 0; position: relative; }
  .row.busy { opacity: .6; }
  .row.swiping { background: #ECE8DE; }
  .row.swipe-ready { background: #E4EEE8; }
  .night .row.swiping { background: #24302A; }
  .night .row.swipe-ready { background: #1D2E26; }
  .row.swiping .row-slide { background: #FFFFFF; }
  .night .row.swiping .row-slide { background: #1A2420; }
  .group-tomorrow .row.swiping .row-slide { background: #FBEBDD; }
  .night .group-tomorrow .row.swiping .row-slide { background: #2E2219; }
  .swipe-label { position: absolute; top: 0; bottom: 0; display: flex; align-items: center; padding: 0 28px; font-size: 24px; font-weight: 700; color: #2E5B45; opacity: .35; transition: opacity .15s; }
  .swipe-label.left { left: 0; }
  .swipe-label.right { right: 0; color: #B42318; }
  .night .swipe-label { color: #8FD1AE; }
  .night .swipe-label.right { color: #FF8A7A; }
  .swipe-ready .swipe-label { opacity: 1; }
  .picker { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
  /* A picker gets a full-width line of its own under the row, lined up with the title (#140). */
  .row-slide > .picker { -webkit-flex-basis: 100%; flex-basis: 100%; margin-left: 22px; }
  .row-slide > .tick ~ .picker { margin-left: 70px; }
  .picker .btn { margin-left: 0; min-height: 48px; padding: 0 12px; }
  /* The row's tray (#151): big labelled buttons on a line of their own, like a picker. */
  .tray { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 8px; }
  .row-slide > .tray { -webkit-flex-basis: 100%; flex-basis: 100%; margin-left: 22px; }
  .row-slide > .tick ~ .tray { margin-left: 70px; }
  .tray .source { flex-basis: 100%; font-size: 20px; color: #5A5F58; }
  .night .tray .source { color: #A9B0A6; }
  /* The whole write-up (#200): its own lines kept, readable from across the kitchen. */
  .tray .details { flex-basis: 100%; margin: 0; font-size: 22px; line-height: 1.4; white-space: pre-line; overflow-wrap: anywhere; }
  .tray .btn { margin-left: 0; min-height: 64px; padding: 0 22px; font-size: 22px; }
  /* The buttons share one line on the wall screen; on a narrow window they wrap as before. */
  .tray-btns { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; -webkit-flex-basis: 100%; flex-basis: 100%; }
  @media (min-width: 900px) {
    .tray-btns { flex-wrap: nowrap; gap: 8px; }
    .tray-btns .btn { flex: 0 1 auto; min-width: 0; white-space: nowrap; padding: 0 14px; font-size: 20px; }
    .tray-btns .btn.link { font-size: 20px; }
  }
  .tray .btn.link { line-height: 60px; font-size: 22px; border-color: #2E5B45; }
  .picker .btn.icon { min-width: 48px; padding: 0; }
  /* The question has a line of its own, so the buttons fit on one line on the Elo (1080 px, portrait). */
  .picker-q { -webkit-flex-basis: 100%; flex-basis: 100%; font-size: 18px; font-weight: 700; }
  .btn.person { font-size: 19px; white-space: nowrap; }
  .btn[aria-pressed="true"] .dot { box-shadow: 0 0 0 2px #FFFFFF; }
  /* The ✓ always takes its space, so ticking a name doesn't move the others. */
  .btn.person[aria-pressed]::after { content: "✓"; display: inline-block; width: .9em; margin-left: 2px; visibility: hidden; }
  .btn.person[aria-pressed="true"]::after { visibility: visible; }
  .row.gone .title { text-decoration: line-through; color: #5A5F58; }
  .night .row.gone .title { color: #A9B0A6; }
  .rmsg { display: block; font-size: 18px; font-weight: 700; color: #2E5B45; margin-top: 4px; }
  .night .rmsg { color: #8FD1AE; }
  .notebox { display: block; margin-top: 8px; }
  .notebox textarea { display: block; width: 100%; box-sizing: border-box; font-size: 22px; font-family: inherit; padding: 10px 12px; border-radius: 12px; border: 2px solid #8A867B; }
  .notebox .btn { margin: 8px 8px 0 0; }
  .noteleft { display: block; font-size: 16px; color: #5A5F58; margin-top: 4px; }
  .night .noteleft { color: #A9B0A6; }
  .foot { padding: 8px 40px 32px; font-size: 18px; color: #5A5F58; }
  .night .foot { color: #A9B0A6; }
  .updated.stale { color: #FFFFFF; background: #B42318; padding: 4px 10px; border-radius: 8px; font-weight: 700; }

  /* The Inbox (Home) and To check (Tasks). */
  .ihead { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; margin-bottom: 4px; }
  .panel .ihead h2 { margin: 0; }
  .isum { flex: 1; font-size: 20px; font-weight: 700; color: #5A5F58; }
  .night .isum { color: #A9B0A6; }
  .ihead .btn, .ibtns .btn { margin-left: 0; }
  .irow { padding: 16px 0; border-bottom: 1px solid #E2DED3; }
  .irow:last-child { border-bottom: none; }
  .night .irow { border-color: #2C3833; }
  .ilabel { display: inline-block; padding: 4px 14px; margin-bottom: 6px; border-radius: 999px; font-size: 18px; font-weight: 700; }
${inboxLabelCss}
  .iq, .ichange { display: block; font-size: 21px; margin-top: 4px; }
  .ichange { font-weight: 700; }
  .imeta, .isrc { display: block; font-size: 18px; color: #5A5F58; margin-top: 4px; }
  .night .imeta, .night .isrc { color: #A9B0A6; }
  .iwho { font-weight: 700; color: #1B1F1C; }
  .night .iwho { color: #EAE6DA; }
  .ibtns { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 10px; }
  .ibtns:empty { display: none; }
  .btn[disabled] { opacity: .45; cursor: default; }
  .irow.gone .title { text-decoration: line-through; color: #5A5F58; }
  .night .irow.gone .title { color: #A9B0A6; }
  .irow.busy { opacity: .6; }
  .changebox .change-lines { list-style: none; margin: 0 0 6px; padding: 0; font-size: 21px; }
  .changebox .change-lines li { padding: 4px 0; }
  .cl-label { display: inline-block; min-width: 90px; font-weight: 700; }
  .convertbox label { display: inline-block; margin: 0 14px 8px 0; font-size: 20px; font-weight: 700; }
  .convertbox input { font-size: 22px; font-family: inherit; min-height: 48px; padding: 4px 10px; border-radius: 12px; border: 2px solid #8A867B; }
  .changed { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 8px; }
  .changed .btn { margin-left: 0; }
  .heard { width: 100%; margin-top: 10px; }
  .heard-item { display: block; font-size: 22px; margin-bottom: 6px; }
  .heard-choices { list-style: none; margin: 0 0 8px; padding: 0; display: flex; flex-direction: column; gap: 8px; }
  .heard-choices .btn { width: 100%; text-align: left; margin-left: 0; }
  .tabadd { width: 100%; }
  .tabadd-items { list-style: none; margin: 0 0 4px; padding: 0; font-size: 22px; }
  .tabadd-items li { padding: 4px 0; }
  .inbox .more { border-style: solid; min-height: 56px; box-sizing: border-box; line-height: 28px; background: transparent; color: inherit; font-family: inherit; cursor: pointer; }
`;
