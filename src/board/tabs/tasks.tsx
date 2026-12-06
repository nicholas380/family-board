import { aboutNames } from "../../integrations/eventDescription.js";
import { inboxRowView } from "../inbox.js";
import { ToCheckList } from "../inboxView.js";
import { TabAddForm } from "../tabAddView.js";
import { List, personColour } from "../view.js";
import type { BoardItem } from "../data.js";
import type { BoardTab, TabContext } from "./types.js";

/** Whether a task is about the person (alone or among others) or claimed by them. */
function isFor(item: BoardItem, who: string): boolean {
  const key = who.toLowerCase();
  return aboutNames(item.about).some((n) => n.toLowerCase() === key) || (item.assignee ?? "").toLowerCase() === key;
}

/**
 * Tasks: an add box that makes only tasks (#144, see ../tabAdd.ts), then
 * "To check" (the Inbox's rows that need a person, all of them), then each
 * project's open tasks, which "Show" (?who=Sam) narrows to the ones about
 * or claimed by one person. The section keeps its old #sorting
 * anchor, and each row its task-/event- anchor, so older links still land.
 */
export const tasksTab: BoardTab = {
  id: "tasks",
  title: "Tasks · Family Board",
  inbox: true,
  render(ctx: TabContext) {
    const common = { csrf: ctx.csrf, back: ctx.back, today: ctx.today, settings: ctx.settings, nightColours: ctx.nightColours, people: ctx.people, islands: ctx.islands, change: ctx.canChange, mic: ctx.canSpeak };
    const toCheck = (ctx.inbox?.entries ?? []).map((entry) =>
      inboxRowView(entry, { settings: ctx.settings, nightColours: ctx.nightColours, now: ctx.now, timeZone: ctx.timeZone, change: ctx.canChange, back: ctx.back }),
    );
    // Only one of the household's own names counts; anything else shows everyone.
    const who = ctx.aboutNames.find((n) => n.toLowerCase() === (ctx.query.who ?? "").trim().toLowerCase()) ?? null;
    const filter =
      ctx.aboutNames.length > 0 ? (
      <nav class="whofilter" aria-label="Show tasks for">
        <a class="btn person" href="/board/tasks" aria-pressed={who === null ? "true" : "false"}>Everyone</a>
        {ctx.aboutNames.map((n) => (
          <a class="btn person" href={`/board/tasks?who=${encodeURIComponent(n)}`} aria-pressed={who === n ? "true" : "false"}>
            <span class="dot" aria-hidden="true" style={`background:${personColour(n, ctx.settings, ctx.nightColours)}`}></span>
            {n}
          </a>
        ))}
      </nav>
      ) : null;
    const addBox = ctx.canTabAdd ? <TabAddForm kind="task" csrf={ctx.csrf} islands={ctx.islands} mic={Boolean(ctx.canSpeak)} /> : null;
    return (
      <>
        {/* On the same row as "+ Add", set apart at the right, and out of the way while the add box is open. */}
        {addBox ? <div class="addrow">{addBox}{filter}</div> : filter}
        <section class="panel" id="sorting" aria-labelledby="h-sorting">
          <h2 id="h-sorting">To check</h2>
          <p class="empty">Added by Family Board. Keep what's right, remove what isn't.</p>
          <ToCheckList rows={toCheck} csrf={ctx.csrf} islands={ctx.islands} mic={Boolean(ctx.canSpeak)} />
        </section>
        {ctx.data.projects.map((p) => (
          <section class="panel" aria-label={p.name}>
            <h2>{p.name}</h2>
            <List
              items={who ? p.items.filter((i) => isFor(i, who)) : p.items}
              empty={who ? `Nothing open for ${who}.` : "Nothing open."}
              {...common}
            />
          </section>
        ))}
      </>
    );
  },
};
