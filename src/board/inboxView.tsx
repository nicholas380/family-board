import { toneClass } from "./inbox.js";
import {
  INBOX_EMPTY,
  INBOX_LABELS,
  INBOX_PREVIEW,
  inboxSummary,
  needsYou,
  type InboxProps,
  type InboxRowView,
} from "./shared.js";
import { ActionForm, Island } from "./view.js";

/**
 * The Inbox as plain HTML: forms and links that work with no JavaScript.
 * The "inbox" island (islands/Inbox.tsx) draws the same rows on top, with
 * the buttons working in place, Undo after Keep, and Show all in place.
 *
 * - Home: the Inbox section, with a summary, "Seen all new", up to
 *   INBOX_PREVIEW rows and "Show all N" (a link to ?inbox=all#inbox).
 * - Tasks: "To check", the rows that need a person, all of them.
 */

/** Where Show all and Show fewer go without JavaScript. */
export const SHOW_ALL_HREF = "/board?inbox=all#inbox";
export const SHOW_FEWER_HREF = "/board#inbox";

/**
 * A form posting some activity records: Seen and "Seen all new" (only board
 * state changes), or Apply change and Ignore on a suggestion (#82).
 */
function RecordsForm(props: { action: "inbox-seen" | "inbox-seen-all" | "suggestion-apply" | "suggestion-ignore"; records: string[]; csrf: string; back: string; label: string; ariaLabel?: string; class: string }) {
  return (
    <form method="post" action={`/board/actions/${props.action}`} class="inline">
      <input type="hidden" name="_csrf" value={props.csrf} />
      <input type="hidden" name="records" value={props.records.join(",")} />
      <input type="hidden" name="back" value={props.back} />
      <input type="hidden" name="y" value="" />
      <button type="submit" class={props.class} aria-label={props.ariaLabel}>
        {props.label}
      </button>
    </form>
  );
}

export function InboxRow(props: { row: InboxRowView; csrf: string; back: string }) {
  const { row, csrf, back } = props;
  const item = { kind: row.kind, id: row.id };
  // Keep says where it came from, so the answer offers Keep's Undo.
  const keep = { from: "inbox" };
  return (
    <li id={row.anchor} class={needsYou(row.type) ? "irow ask" : "irow"}>
      <span class={toneClass(row.type)}>{INBOX_LABELS[row.type]}</span>
      <span class="title">{row.title}</span>
      {row.question ? <span class="iq">{row.question}</span> : null}
      {row.change ? <span class="ichange">{row.change}</span> : null}
      <span class="imeta">
        {row.who ? (
          <span class="iwho">
            <span class="dot" aria-hidden="true" style={`background:${row.colour}`}></span>
            {row.who}
          </span>
        ) : null}
        {row.who && row.where ? " · " : ""}
        {row.where}
      </span>
      {row.source ? <span class="isrc">{row.source}</span> : null}
      <div class="ibtns">
        {row.keep ? <ActionForm action="confirm" item={item} csrf={csrf} back={back} class="btn primary" label="Keep" ariaLabel={`Keep: ${row.title}`} extra={keep} /> : null}
        {row.remove ? <ActionForm action="dismiss" item={item} csrf={csrf} back={back} class="btn" label="Remove" ariaLabel={`Remove: ${row.title}`} /> : null}
        {row.done ? <ActionForm action="complete" item={item} csrf={csrf} back={back} class="btn primary" label="Done" ariaLabel={`Done: ${row.title}`} /> : null}
        {row.type === "suggested" ? (
          <>
            <RecordsForm action="suggestion-apply" records={row.records} csrf={csrf} back={back} class="btn primary" label="Apply change" ariaLabel={`Apply change: ${row.title}`} />
            <RecordsForm action="suggestion-ignore" records={row.records} csrf={csrf} back={back} class="btn" label="Ignore" ariaLabel={`Ignore: ${row.title}`} />
          </>
        ) : null}
        {row.changeHref ? (
          <a class="btn link" href={row.changeHref} aria-label={`Change: ${row.title}`}>
            Change
          </a>
        ) : null}
        {row.seen ? <RecordsForm action="inbox-seen" records={row.records} csrf={csrf} back={back} class="btn" label="Seen" ariaLabel={`Seen: ${row.title}`} /> : null}
      </div>
    </li>
  );
}

function Rows(props: { rows: InboxRowView[]; csrf: string; back: string }) {
  return (
    <ul class="rows irows">
      {props.rows.map((row) => (
        <InboxRow row={row} csrf={props.csrf} back={props.back} />
      ))}
    </ul>
  );
}

/** Home's Inbox section. */
export function InboxSection(props: { rows: InboxRowView[]; csrf: string; expanded: boolean; islands: boolean; mic?: boolean }) {
  const { rows, csrf, expanded } = props;
  const back = "";
  const needYou = rows.filter((r) => needsYou(r.type)).length;
  const fresh = rows.filter((r) => !needsYou(r.type));
  const shown = expanded ? rows : rows.slice(0, INBOX_PREVIEW);
  const island: InboxProps = { csrf, rows, mode: "home", expanded, mic: Boolean(props.mic) };
  return (
    <section class="panel inbox" id="inbox" aria-labelledby="h-inbox">
      <Island name="inbox" props={island} enabled={props.islands}>
        <div class="ihead">
          <h2 id="h-inbox">Inbox</h2>
          <span class="isum">{inboxSummary(needYou, fresh.length)}</span>
          {fresh.length > 0 ? (
            <RecordsForm action="inbox-seen-all" records={fresh.flatMap((r) => r.records)} csrf={csrf} back={back} class="btn" label="Seen all new" />
          ) : null}
        </div>
        {rows.length === 0 ? <p class="empty">{INBOX_EMPTY}</p> : <Rows rows={shown} csrf={csrf} back={back} />}
        {rows.length > INBOX_PREVIEW ? (
          <a class="more" href={expanded ? SHOW_FEWER_HREF : SHOW_ALL_HREF}>
            {expanded ? "Show fewer" : `Show all ${rows.length}`}
          </a>
        ) : null}
      </Island>
    </section>
  );
}

/** The Tasks tab's "To check": the rows that need a person, all of them. */
export function ToCheckList(props: { rows: InboxRowView[]; csrf: string; islands: boolean; mic?: boolean }) {
  const rows = props.rows.filter((r) => needsYou(r.type));
  const island: InboxProps = { csrf: props.csrf, rows, mode: "tasks", expanded: true, mic: Boolean(props.mic) };
  return (
    <Island name="inbox" props={island} enabled={props.islands}>
      {rows.length === 0 ? <p class="empty">Nothing to check.</p> : <Rows rows={rows} csrf={props.csrf} back="/tasks" />}
    </Island>
  );
}
