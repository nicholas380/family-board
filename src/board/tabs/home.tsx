import { addDays } from "../../time.js";
import { ADD_PLACEHOLDER, ADD_TEXT_MAX, DRAFT_ID, LATER_ID } from "../shared.js";
import { anchorFor } from "../attention.js";
import { inboxRowView } from "../inbox.js";
import { InboxSection } from "../inboxView.js";
import { AddToggle, Island, List, shortDay, personColour } from "../view.js";
import type { BoardTab, TabContext } from "./types.js";

/**
 * Home: this week's events (each a link to it on Calendar), then the to-do list (Ready for tomorrow, and
 * Today and overdue), and the Inbox: what Family Board needs checked, and
 * what it added or changed lately (see ../inbox.ts). When voice capture is
 * set up, a "+ Add" button at the top opens a box that takes a whole sentence
 * of things to add (POST /board/voice-add).
 *
 * So To do stays on the screen in a busy week, only today's and tomorrow's
 * events are rows; the rest of the week is under one "Later this week" line
 * (a plain <details>), open from the start only when today and tomorrow are
 * empty. The Inbox goes first whenever there's anything in it, and isn't
 * there at all when it's empty.
 */
export const homeTab: BoardTab = {
  id: "home",
  title: "Family Board",
  inbox: true,
  render(ctx: TabContext) {
    const { data, today, settings, nightColours } = ctx;
    const lastDay = addDays(today, 6);
    const week = data.calendar.filter((d) => d.date >= today && d.date <= lastDay);
    const rows = week.flatMap((d) => d.events.map((e) => ({ day: d.date, event: e })));
    // Today and tomorrow in full; the rest of the week under one tap, so To do stays on screen.
    const tomorrow = addDays(today, 1);
    const soon = rows.filter((r) => r.day <= tomorrow);
    const later = rows.filter((r) => r.day > tomorrow);
    const laterDays = week.filter((d) => d.date > tomorrow && d.events.length > 0).map((d) => ({ date: d.date, count: d.events.length }));
    const weekRow = ({ day, event }: (typeof rows)[number]) => (
      // The whole row is a plain link to the event on Calendar's list (#156).
      <a class="week-row" id={anchorFor(event)} href={`/board/calendar?day=${day}#${anchorFor(event)}`}>
        <span class={day === today ? "badge today" : day === tomorrow ? "badge tomorrow" : "badge"}>{shortDay(day, today)}</span>
        <span class="wtime">{event.time ?? "All day"}</span>
        <span class="wtitle">{event.title}</span>
        {event.about ? (
          <span class="who">
            <span class="dot" aria-hidden="true" style={`background:${personColour(event.about, settings, nightColours)}`}></span>
            {event.about}
          </span>
        ) : null}
      </a>
    );
    const readyForTomorrow = [...data.tomorrow.prep, ...data.tomorrow.tasks].filter((i) => i.project !== "Shopping");
    const common = { csrf: ctx.csrf, back: ctx.back, today, settings, nightColours, people: ctx.people, aboutNames: ctx.aboutNames, islands: ctx.islands, change: ctx.canChange, mic: ctx.canSpeak };
    const inbox = (ctx.inbox?.entries ?? []).map((entry) =>
      inboxRowView(entry, { settings, nightColours, now: ctx.now, timeZone: ctx.timeZone, anchorPrefix: "inbox-", change: ctx.canChange, back: ctx.back }),
    );

    const inboxSection =
      inbox.length > 0 ? <InboxSection rows={inbox} csrf={ctx.csrf} expanded={ctx.query.inbox === "all"} islands={ctx.islands} mic={Boolean(ctx.canSpeak)} /> : null;

    return (
      <>
        {ctx.canAdd ? <AddByText csrf={ctx.csrf} islands={ctx.islands} mic={Boolean(ctx.canSpeak)} /> : null}

        {inboxSection}

        <section class="panel" aria-labelledby="h-week">
          <h2 id="h-week">This week</h2>
          {soon.length === 0 ? <p class="empty">{later.length === 0 ? "Nothing on this week." : "Nothing today or tomorrow."}</p> : null}
          {soon.map(weekRow)}
          {later.length > 0 ? (
            <details id={LATER_ID} class="later" open={soon.length === 0}>
              <summary>
                <span class="later-head">Later this week</span>
                <span class="later-days">
                  {laterDays.map((d) => (
                    <span class="later-day">
                      {shortDay(d.date, today).split(" ")[0]}
                      <span class="later-n">{d.count}</span>
                    </span>
                  ))}
                </span>
              </summary>
              {later.map(weekRow)}
            </details>
          ) : null}
        </section>

        <section class="panel" aria-labelledby="h-todo">
          <h2 id="h-todo">To do</h2>
          <div class="group-tomorrow">
            <h3>{`Ready for tomorrow · ${data.tomorrow.dayName.slice(0, 3)} ${Number(data.tomorrow.date.slice(8, 10))}`}</h3>
            <List items={readyForTomorrow} empty="Nothing to get ready." {...common} />
          </div>
          <h3>Today and overdue</h3>
          <List items={data.today.tasks} empty="Nothing due today." {...common} />
        </section>

      </>
    );
  },
};

/**
 * "Say or type what to add": a plain form, so it works without JavaScript
 * (the answer is a page of its own). With the islands, AddBox replaces it
 * and answers in place with a line under the box (#101). The board's script
 * keeps half-typed text through its refreshes (see DRAFT_ID). The mic
 * (#78) is only in the island: without JavaScript, typing is the whole feature.
 * It sits closed under a "+ Add" button at the top of Home (#152): a plain
 * <details>, so it opens and closes without JavaScript too.
 */
function AddByText(props: { csrf: string; islands: boolean; mic: boolean }) {
  return (
    <AddToggle>
      <section class="panel addtext" aria-labelledby="h-add">
        <Island name="add" props={{ csrf: props.csrf, mic: props.mic }} enabled={props.islands}>
          <form method="post" action="/board/voice-add" class="addbar">
            <input type="hidden" name="_csrf" value={props.csrf} />
            <label for={DRAFT_ID} id="h-add" class="addlabel">
              Say or type what to add
            </label>
            <input id={DRAFT_ID} type="text" name="text" maxlength={ADD_TEXT_MAX} placeholder={ADD_PLACEHOLDER} autocomplete="off" required />
            <button type="submit" class="btn primary">
              Add
            </button>
          </form>
        </Island>
      </section>
    </AddToggle>
  );
}
