import { BOUGHT_DAYS } from "../data.js";
import { shoppingHeading, UNDO_WINDOW_MS, type ShoppingProps } from "../shared.js";
import { Island, List, rowView } from "../view.js";
import type { BoardTab, TabContext } from "./types.js";

const EMPTY = "Nothing on the list.";

/** "today 14:05", "yesterday 09:10", or "Mon 24 Nov", in the family's timezone. */
function whenBought(iso: string, now: Date, timeZone: string): string {
  const day = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone }).format(d);
  const then = new Date(iso);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false }).format(then);
  if (day(then) === day(now)) return `today ${time}`;
  if (day(then) === day(new Date(now.getTime() - 86_400_000))) return `yesterday ${time}`;
  return new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short" }).format(then).replace(",", "");
}

/**
 * Shopping: add things, tick them off when bought, or × to delete one that
 * isn't needed. With islands, the "shopping" island takes over the add box
 * and the list, so the keyboard stays up between items.
 */
export const shoppingTab: BoardTab = {
  id: "shopping",
  title: "Shopping · Family Board",
  render(ctx: TabContext) {
    const n = ctx.data.shopping.length;
    const opts = { back: ctx.back, today: ctx.today, settings: ctx.settings, nightColours: ctx.nightColours, shopping: true };
    const deleted = ctx.data.recentlyDeleted
      .map((d) => ({ id: d.id, title: d.title, msLeft: Date.parse(d.at) + UNDO_WINDOW_MS - ctx.now.getTime() }))
      .filter((d) => d.msLeft > 0);
    const island: ShoppingProps = {
      csrf: ctx.csrf,
      empty: EMPTY,
      rows: ctx.data.shopping.map((item) => rowView(item, opts)),
      deleted,
      mic: Boolean(ctx.canSpeak),
    };
    const bought = ctx.bought;
    const onList = new Set(ctx.data.shopping.map((i) => i.title.trim().toLowerCase()));
    return (
      <section class="panel shop" aria-labelledby="h-shop">
        <Island name="shopping" props={island} enabled={ctx.islands}>
          <h2 id="h-shop">{shoppingHeading(n)}</h2>
          <form method="post" action="/board/shopping/add" class="addbar">
            <input type="hidden" name="_csrf" value={ctx.csrf} />
            <label for="add-item" class="sr">Add to the list</label>
            <input id="add-item" type="text" name="title" maxlength={200} placeholder="Add to the list" autocomplete="off" required />
            <button type="submit" class="btn primary">Add</button>
          </form>
          <List items={ctx.data.shopping} empty={EMPTY} csrf={ctx.csrf} {...opts} />
        </Island>
        <div class={bought === undefined ? "bought" : "bought open"}>
          {bought === undefined ? (
            <a class="btn" href="/board/shopping?bought=1">Recently bought</a>
          ) : (
            <>
              <div class="bought-head">
                <h3 id="h-bought">Recently bought</h3>
                <a class="btn" href="/board/shopping">Hide</a>
              </div>
              <p class="muted">Ticked off in the last {BOUGHT_DAYS} days.</p>
              {bought === "unavailable" ? (
                <p>Couldn't get the list from Todoist just now.</p>
              ) : bought.length === 0 ? (
                <p>Nothing ticked off in the last {BOUGHT_DAYS} days.</p>
              ) : (
                <ul class="rows" aria-labelledby="h-bought">
                  {bought.map((b) => (
                    <li class="row">
                      <div class="row-main">
                        <span class="title">{b.title}</span>
                        <span class="meta">
                          {whenBought(b.at, ctx.now, ctx.timeZone)}
                          {onList.has(b.title.trim().toLowerCase()) ? " · on the list" : ""}
                        </span>
                      </div>
                      {onList.has(b.title.trim().toLowerCase()) ? null : (
                        <form method="post" action="/board/shopping/add" style="display:inline">
                          <input type="hidden" name="_csrf" value={ctx.csrf} />
                          <input type="hidden" name="title" value={b.title} />
                          <input type="hidden" name="bought" value="1" />
                          <button type="submit" class="btn">Add again</button>
                        </form>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </section>
    );
  },
};
