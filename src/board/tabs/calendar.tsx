import { addDays, dayNameOf } from "../../time.js";
import { CALENDAR_PAGE_DAYS, type BoardDay } from "../data.js";
import { dayDate } from "../inbox.js";
import { TabAddForm } from "../tabAddView.js";
import { List, personColour, shortDay } from "../view.js";
import type { BoardTab, TabContext } from "./types.js";

/** How many event titles a grid cell shows before "+N". */
export const TITLES_PER_CELL = 3;
/** How many days with events the list under the grid shows. */
const LIST_DAYS = 10;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const HEADS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthOf = (date: string) => MONTHS[Number(date.slice(5, 7)) - 1]!;
const dayNum = (date: string) => Number(date.slice(8, 10));
const calendarHref = (day: string | null) => (day ? `/board/calendar?day=${day}#grid` : "/board/calendar#grid");

/**
 * Calendar: four weeks as a grid, Monday first, each day showing its event
 * titles (truncated, with "+N" when they don't fit), all-day ones first as
 * tinted bars. Tapping a day lists the events from that day onward, as plain
 * links, each day under its own band, with all-day rows tinted (#172). Above the grid, an add box
 * that makes only events (#144, see ../tabAdd.ts). The list's rows are the
 * board's usual rows: Note on every event, and Confirm and × on Family
 * Board's suggestions only, as forms (and the items island when it loads).
 *
 * The grid is one page of four weeks out of the CALENDAR_PAGES the data holds
 * (#207): the page the chosen day (?day=) is on, so tapping a day keeps the
 * page. Previous and Next are links to the first day of the page either side
 * (Previous back to the first page goes to today). Beside the heading, "Back
 * to today" on any later page, and "Go to day": a <details> button that opens
 * a plain GET form with a date box. All of it works without script.
 */
export const calendarTab: BoardTab = {
  id: "calendar",
  title: "Calendar · Family Board",
  render(ctx: TabContext) {
    const { data, today, settings, nightColours } = ctx;
    const days = data.calendar;
    const asked = ctx.query.day;
    const selected = asked && ISO_DATE.test(asked) && days.some((d) => d.date === asked) ? asked : today;
    const listed = days.filter((d) => d.date >= selected && d.events.length > 0).slice(0, LIST_DAYS);
    const pages = Math.ceil(days.length / CALENDAR_PAGE_DAYS);
    const page = Math.max(0, Math.floor(days.findIndex((d) => d.date === selected) / CALENDAR_PAGE_DAYS));
    const shown = days.slice(page * CALENDAR_PAGE_DAYS, (page + 1) * CALENDAR_PAGE_DAYS);
    const first = shown[0]?.date ?? today;
    const last = shown[shown.length - 1]?.date ?? today;
    const prev = page === 0 ? null : page === 1 ? calendarHref(null) : calendarHref(days[(page - 1) * CALENDAR_PAGE_DAYS]!.date);
    const next = page + 1 < pages ? calendarHref(days[(page + 1) * CALENDAR_PAGE_DAYS]!.date) : null;
    // A day outside this month shows its month, so later pages can't be misread.
    const dayHead = (date: string) => (date.slice(0, 7) === today.slice(0, 7) ? `${dayNameOf(date)} ${dayNum(date)}` : `${dayNameOf(date)} ${dayNum(date)} ${monthOf(date)}`);
    const colour = (who: string | null) => personColour(who, settings, nightColours);

    const cellClass = (d: BoardDay) =>
      ["cell", d.date < today ? "past" : "", d.date === today ? "today" : "", d.date === selected ? "sel" : ""].filter(Boolean).join(" ");

    return (
      <>
        {ctx.canTabAdd ? <TabAddForm kind="event" csrf={ctx.csrf} islands={ctx.islands} mic={Boolean(ctx.canSpeak)} /> : null}
        <section class="panel" id="grid" aria-labelledby="h-grid">
          <div class="calhead">
            <h2 id="h-grid">{page === 0 ? "Next four weeks" : `${dayDate(first)} to ${dayDate(last)}`}</h2>
            <div class="calactions">
              {page > 0 ? (
                <a class="btn" href={calendarHref(null)}>
                  Back to today
                </a>
              ) : null}
              {/* A plain <details>, so it opens and closes without script. */}
              <details class="gotoday">
                <summary class="btn">Go to day</summary>
                <form class="goto" method="get" action="/board/calendar#list">
                  <label for="goto-day">Day</label>
                  <input id="goto-day" type="date" name="day" value={selected} min={days[0]?.date} max={days[days.length - 1]?.date} required />
                  <button class="btn" type="submit">
                    Go
                  </button>
                </form>
              </details>
            </div>
          </div>
          <div class="calnav">
            {prev ? (
              <a class="btn link" href={prev}>
                ‹ Previous 4 weeks
              </a>
            ) : (
              <span />
            )}
            {next ? (
              <a class="btn link" href={next}>
                Next 4 weeks ›
              </a>
            ) : (
              <span />
            )}
          </div>
          <div class="grid">
            {HEADS.map((h) => (
              <span class="gh">{h}</span>
            ))}
            {shown.map((d, i) => {
              const titles = d.events.slice(0, TITLES_PER_CELL);
              const extra = d.events.length - titles.length;
              return (
                <a class={cellClass(d)} href={`/board/calendar?day=${d.date}#list`} aria-label={`${d.dayName} ${Number(d.date.slice(8, 10))}: ${d.events.length} events`}>
                  <span class="num">{i === 0 || dayNum(d.date) === 1 ? `${dayNum(d.date)} ${monthOf(d.date)}` : String(dayNum(d.date))}</span>
                  {titles.map((e) =>
                    e.time ? (
                      <span class="cev" style={`border-color:${colour(e.about)}`}>{`${e.time} ${e.title}`}</span>
                    ) : (
                      // All day: a bar tinted in the person's colour (hex plus alpha), first in the cell (#172).
                      <span class="cev allday" style={`border-color:${colour(e.about)};background:${colour(e.about)}33`}>
                        {e.title}
                      </span>
                    ),
                  )}
                  {extra > 0 ? <span class="cmore">{`+${extra}`}</span> : null}
                </a>
              );
            })}
          </div>
        </section>

        <section class="panel" id="list" aria-labelledby="h-list">
          {/* A day's list is below the four weeks, which are a scroll, or this, away (#208). */}
          <div class="listhead">
            <h2 id="h-list">From {selected === today ? "today" : selected === addDays(today, 1) ? "tomorrow" : dayHead(selected)}</h2>
            <a class="btn" href="#h-grid">
              Back to the four weeks
            </a>
          </div>
          {listed.length === 0 ? <p class="empty">Nothing coming up.</p> : null}
          {listed.map((d) => (
            <div class={d.date === today ? "day today" : d.date === addDays(today, 1) ? "day tomorrow" : "day"}>
              <h3 class="day-head">{d.date === today || d.date === addDays(today, 1) ? `${shortDay(d.date, today)}, ${d.dayName}` : dayHead(d.date)}</h3>
              <List
                items={d.events}
                empty=""
                csrf={ctx.csrf}
                back={ctx.back}
                today={today}
                settings={settings}
                nightColours={nightColours}
                islands={ctx.islands}
                change={ctx.canChange}
                mic={ctx.canSpeak}
                aboutNames={ctx.aboutNames}
                calendar
              />
            </div>
          ))}
        </section>
      </>
    );
  },
};
