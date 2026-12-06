/** @jsxImportSource preact */
import { useRef, useState } from "preact/hooks";
import { MESSAGES, SHOPPING_MAX, shoppingHeading, type RowView, type ShoppingProps } from "../shared.js";
import { useAdd } from "./AddBox.js";
import { sendAction, type Send, type Transcribe } from "./api.js";
import { canRecord, MicButton, MicPanel, useMic, type StartRecording } from "./Mic.js";
import { Row } from "./Row.js";
import { rowState, useRows, type RowState } from "./rows.js";

/** A Shopping row the island makes itself: a new item, or one deleted lately. */
export function shoppingRow(id: string, title: string): RowView {
  return {
    kind: "task", id, anchor: id ? "task-" + id.replace(/[^A-Za-z0-9_-]/g, "") : "", title, proposed: false,
    meta: "", late: false, who: null, colour: "", doer: null, doerColour: "", notes: [],
    confirm: false, dismiss: false, note: false, delete: true, claimHref: null, claimed: false, about: null, aboutColour: "", changeHref: null,
  };
}

/** Where a title goes in the list, which is in title order like the server's. */
export function insertAt(rows: RowState[], title: string): number {
  for (let i = 0; i < rows.length; i++) if (rows[i]!.row.title.localeCompare(title) > 0) return i;
  return rows.length;
}

/**
 * The "shopping" island: the add box and the list. Adding keeps the text
 * box focused, so the keyboard stays up for the next item. × deletes with an
 * Undo in the row's place for 10 minutes (the server sends recent deletions,
 * so the Undo survives the page's refresh).
 *
 * The mic (#78) sits by Add. What it heard goes through Home's add
 * (voice-add), so "loo roll and milk" becomes two items and anything that
 * isn't shopping goes where it belongs; the list refreshes once Shopping
 * has something new.
 */
export function Shopping(props: ShoppingProps & { send?: Send; start?: StartRecording; transcribe?: Transcribe }) {
  const send = props.send || sendAction;
  const api = useRows(
    () => {
      const list = props.rows.map((r) => rowState(r));
      props.deleted.forEach((d) => {
        const gone = rowState(shoppingRow(d.id, d.title), {
          status: "deleted",
          message: MESSAGES.deleted!,
          undo: { action: "restore", id: d.id },
          undoLeft: d.msLeft,
        });
        list.splice(insertAt(list, d.title), 0, gone);
      });
      return list;
    },
    props.csrf,
    send,
  );
  const input = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState<string | null>(null);
  const spoken = useAdd(props.csrf, send, "shopping", (added) => added.some((a) => a.where === "Shopping"));
  const mic = useMic({ csrf: props.csrf, typed: () => input.current, start: props.start, transcribe: props.transcribe });
  const withMic = !!props.mic && (!!props.start || canRecord());

  const add = (e: Event) => {
    e.preventDefault();
    const box = input.current;
    if (!box) return;
    const title = box.value.replace(/\s+/g, " ").replace(/^ | $/g, "");
    if (!title) return;
    if (title.length > SHOPPING_MAX) return setMessage(MESSAGES.invalid!);
    box.value = "";
    box.focus();
    setMessage(null);
    api.insert(rowState(shoppingRow("", title)), insertAt(api.rows, title), (done) => {
      send("add", { title }, props.csrf, (result) => {
        if (!result.ok || !result.id) {
          setMessage("Couldn't add " + title + ". " + (MESSAGES[result.outcome] || MESSAGES.failed));
          if (!box.value) box.value = title;
        }
        done(result.ok, result.id);
      });
    });
  };

  let open = 0;
  api.rows.forEach((r) => {
    if (r.status === "open") open++;
  });
  return (
    <>
      <h2 id="h-shop">{shoppingHeading(open)}</h2>
      <form method="post" action="/board/shopping/add" class="addbar" onSubmit={add}>
        <input type="hidden" name="_csrf" value={props.csrf} />
        <label for="add-item" class="sr">Add to the list</label>
        <input id="add-item" ref={input} type="text" name="title" maxLength={SHOPPING_MAX} placeholder="Add to the list" autoComplete="off" />
        <button type="submit" class="btn primary">Add</button>
        {withMic ? <MicButton mic={mic} /> : null}
      </form>
      {withMic ? <MicPanel mic={mic} busy={spoken.busy} add={spoken.submit} /> : null}
      {spoken.message ? <p class="rmsg" role="status">{spoken.message}</p> : null}
      {spoken.lines ? (
        <ul class={spoken.fading ? "addline fade" : "addline"} role="status">
          {spoken.lines.map((l) => (
            <li>{l}</li>
          ))}
        </ul>
      ) : null}
      {message ? <p class="rmsg" role="status">{message}</p> : null}
      {api.rows.length === 0 ? (
        <p class="empty">{props.empty}</p>
      ) : (
        <ul class="rows">
          {api.rows.map((s) => (
            <Row key={s.key} state={s} api={api} />
          ))}
        </ul>
      )}
    </>
  );
}
