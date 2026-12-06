/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import {
  INBOX_EMPTY,
  IDLE_MS,
  INBOX_LABELS,
  INPUT_EVENTS,
  INBOX_PREVIEW,
  inboxSummary,
  inboxTone,
  MESSAGES,
  needsYou,
  UNDO_WINDOW_MS,
  type ApiResult,
  type InboxProps,
  type InboxRowView,
  type UndoAction,
} from "../shared.js";
import { sendAction, type Send } from "./api.js";
import { ChangeBox } from "./ChangeBox.js";
import type { StartRecording } from "./Mic.js";
import type { Transcribe } from "./api.js";
import { onTick } from "./ticks.js";

/**
 * The "inbox" island: the Inbox on Home (and To check on Tasks), drawn as
 * the server draws it (inboxView.tsx), with the buttons working in place.
 *
 * - Keep, Remove and Done show their result at once, then send it; if the
 *   service says no, the row goes back with the usual message. After Keep
 *   the label reads "Kept", with an Undo for 10 minutes (as after Done).
 *   Remove has the same Undo: a task is re-opened, an event comes back
 *   out of Google's bin (#35).
 * - Seen and "Seen all new" take the rows away at once, and so does Ignore
 *   on a suggested change.
 * - Apply change on a suggestion: the label reads "Changed", with an Undo
 *   for 10 minutes (the change's own Undo, as after the Change button).
 *   After Undo it reads "Put back"; the suggestion doesn't come back.
 * - A task ticked done in a list on the page (Home or Tasks) takes its rows
 *   away, and Undo of the tick brings them back as they were (#104).
 * - Keep or Remove on a task that's already done (or gone) says "This was
 *   already done" and the row goes.
 * - Show all shows every row in place and becomes Show fewer. It folds back
 *   after IDLE_MS with no touches, and the page's regular refresh starts
 *   it folded again. While it's shown in full the address says so
 *   (?inbox=all), so a refresh in place (after Apply, say) keeps it.
 *
 * Nothing here decides what's allowed: the service does, with the same
 * checks as the forms.
 */

type Status = "open" | "kept" | "removed" | "done" | "seen" | "applied" | "undone";

interface InboxRowState {
  /** Its own key: one item can have two rows (a suggestion and a change). */
  key: number;
  row: InboxRowView;
  status: Status;
  busy: boolean;
  message: string | null;
  undo: UndoAction | null;
  /** Its task was ticked done in a list on the page; hidden until that's undone. */
  ticked?: boolean;
}

const LABEL_AFTER: Record<Exclude<Status, "open">, string> = {
  kept: "Kept", removed: "Removed", done: "Done", seen: "Seen", applied: "Changed", undone: "Put back",
};
const messageFor = (r: ApiResult) => r.reason || MESSAGES[r.outcome] || MESSAGES.failed!;

/**
 * Puts an Undo in the address, as the plain board does, so the message bar
 * still offers it after the page's next refresh.
 */
function rememberUndo(undo: UndoAction | null): void {
  if (!(window.history && window.history.replaceState)) return;
  const path = window.location.pathname;
  // Show all stays in the address alongside it.
  let query = /[?&]inbox=all(&|$)/.test(window.location.search) ? "?inbox=all" : "";
  const and = () => (query ? query + "&" : "?");
  if (undo && undo.action === "unconfirm") query = and() + "msg=kept&unconfirm=" + encodeURIComponent(undo.id) + "&kind=" + (undo.kind || "task");
  else if (undo && undo.action === "undismiss") query = and() + "msg=removed&undismiss=" + encodeURIComponent(undo.id) + "&kind=" + (undo.kind || "task");
  else if (undo && undo.action === "undo") query = and() + "msg=done&undo=" + encodeURIComponent(undo.id);
  else if (undo && undo.action === "change-undo") query = and() + "msg=changed&changeundo=" + encodeURIComponent(undo.id);
  window.history.replaceState(null, "", path + query);
}

/** Puts Show all in the address, or takes it out, leaving the rest. */
function rememberShowAll(on: boolean): void {
  if (!(window.history && window.history.replaceState)) return;
  const params = new URLSearchParams(window.location.search);
  if (on === (params.get("inbox") === "all")) return;
  if (on) params.set("inbox", "all");
  else params.delete("inbox");
  const query = params.toString();
  window.history.replaceState(null, "", window.location.pathname + (query ? "?" + query : "") + window.location.hash);
}

export function Inbox(props: InboxProps & { send?: Send; start?: StartRecording; transcribe?: Transcribe }) {
  const send = props.send || sendAction;
  const home = props.mode === "home";
  const [rows, setRows] = useState<InboxRowState[]>(() =>
    props.rows.map((row, key) => ({ key, row, status: "open", busy: false, message: null, undo: null })),
  );
  const [expanded, setExpanded] = useState(props.expanded);
  const [message, setMessage] = useState<string | null>(null);
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((t) => clearTimeout(t)), []);

  // A tick in a list on the page hides the task's open rows; its Undo shows them again.
  useEffect(
    () =>
      onTick(({ id, done }) =>
        setRows((list) => list.map((r) => (r.row.kind === "task" && r.row.id === id && r.status === "open" ? { ...r, ticked: done } : r))),
      ),
    [],
  );

  // Shown in full, it folds back after a while with no touches.
  useEffect(() => {
    if (home) rememberShowAll(expanded);
    if (!home || !expanded) return;
    let timer = window.setTimeout(() => setExpanded(false), IDLE_MS);
    const touched = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => setExpanded(false), IDLE_MS);
    };
    const events = INPUT_EVENTS;
    events.forEach((e) => document.addEventListener(e, touched, true));
    return () => {
      clearTimeout(timer);
      events.forEach((e) => document.removeEventListener(e, touched, true));
    };
  }, [home, expanded]);

  const patch = (key: number, change: Partial<InboxRowState>) =>
    setRows((list) => list.map((r) => (r.key === key ? { ...r, ...change } : r)));

  function act(state: InboxRowState, status: "kept" | "removed" | "done") {
    if (state.busy || state.status !== "open") return;
    const { row } = state;
    const action = status === "kept" ? "confirm" : status === "removed" ? "dismiss" : "complete";
    const key = state.key;
    patch(key, { status, busy: true, message: null, undo: null });
    send(action, { kind: row.kind, id: row.id }, props.csrf, (result) => {
      if (!result.ok) return patch(key, { ...state, message: messageFor(result) });
      if (result.outcome === "already-done") {
        // Done (or gone) some other way: say so, and the row goes.
        setMessage(MESSAGES["already-done"]!);
        return setRows((list) => list.filter((r) => r.key !== key));
      }
      const undo = result.undo || (status === "kept" ? { action: "unconfirm" as const, id: row.id, kind: row.kind } : null);
      patch(key, { busy: false, undo });
      if (!undo) return;
      rememberUndo(undo);
      timers.current.push(
        window.setTimeout(() => setRows((list) => list.map((r) => (r.key === key && r.undo === undo ? { ...r, undo: null } : r))), UNDO_WINDOW_MS),
      );
    });
  }

  function undo(state: InboxRowState) {
    if (state.busy || !state.undo) return;
    const { action, id, kind } = state.undo;
    // An applied suggestion stays done: Undo puts the event back, not the row's buttons.
    const after: Status = state.status === "applied" ? "undone" : "open";
    patch(state.key, { status: after, busy: true, message: null, undo: null });
    rememberUndo(null);
    send(action, { kind: kind || "task", id }, props.csrf, (result) => {
      if (!result.ok) return patch(state.key, { ...state, undo: null, message: messageFor(result) });
      patch(state.key, { busy: false });
    });
  }

  /** Apply change on a suggestion. The service works the change out again from the row's records. */
  function apply(state: InboxRowState) {
    if (state.busy || state.status !== "open") return;
    const key = state.key;
    patch(key, { status: "applied", busy: true, message: null, undo: null });
    send("suggestion-apply", { records: state.row.records.join(",") }, props.csrf, (result) => {
      if (!result.ok) return patch(key, { ...state, message: messageFor(result) });
      const undo = result.undo || null;
      patch(key, { busy: false, undo });
      if (!undo) return;
      rememberUndo(undo);
      timers.current.push(
        window.setTimeout(() => setRows((list) => list.map((r) => (r.key === key && r.undo === undo ? { ...r, undo: null } : r))), UNDO_WINDOW_MS),
      );
    });
  }

  /** Ignore on a suggestion: the row goes at once, and comes back if it fails. */
  function ignore(state: InboxRowState) {
    if (state.busy || state.status !== "open") return;
    const key = state.key;
    patch(key, { status: "seen", busy: true, message: null });
    send("suggestion-ignore", { records: state.row.records.join(",") }, props.csrf, (result) => {
      if (!result.ok) return patch(key, { ...state, message: messageFor(result) });
      setRows((list) => list.filter((r) => r.key !== key));
    });
  }

  /** Seen for some rows: they go at once, and come back if it fails. */
  function seen(chosen: InboxRowState[], action: "inbox-seen" | "inbox-seen-all") {
    const ids = chosen.map((s) => s.key);
    const records: string[] = [];
    chosen.forEach((s) => s.row.records.forEach((r) => records.push(r)));
    if (ids.length === 0) return;
    setRows((list) => list.map((r) => (ids.indexOf(r.key) >= 0 ? { ...r, status: "seen", busy: true } : r)));
    setMessage(null);
    send(action, { records: records.join(",") }, props.csrf, (result) => {
      if (!result.ok) {
        setMessage(messageFor(result));
        return setRows((list) => list.map((r) => (ids.indexOf(r.key) >= 0 ? { ...r, status: "open", busy: false } : r)));
      }
      setRows((list) => list.filter((r) => ids.indexOf(r.key) < 0));
    });
  }

  const visible = rows.filter((r) => !r.ticked);
  const live = visible.filter((r) => r.status !== "seen");
  const needYou = live.filter((r) => r.status === "open" && needsYou(r.row.type)).length;
  const fresh = live.filter((r) => r.status === "open" && !needsYou(r.row.type));
  const shown = home && !expanded ? visible.slice(0, INBOX_PREVIEW) : visible;

  const list =
    visible.length === 0 ? (
      <p class="empty">{home ? INBOX_EMPTY : "Nothing to check."}</p>
    ) : (
      <ul class="rows irows">
        {shown.map((s) => (
          <Row
            key={s.key}
            state={s}
            csrf={props.csrf}
            send={send}
            onAct={act}
            onUndo={undo}
            onSeen={(x) => seen([x], "inbox-seen")}
            onApply={apply}
            onIgnore={ignore}
            mic={props.mic}
            start={props.start}
            transcribe={props.transcribe}
          />
        ))}
      </ul>
    );

  if (!home) return list;
  return (
    <>
      <div class="ihead">
        <h2 id="h-inbox">Inbox</h2>
        <span class="isum">{inboxSummary(needYou, fresh.length)}</span>
        {fresh.length > 0 ? (
          <button type="button" class="btn" onClick={() => seen(fresh, "inbox-seen-all")}>
            Seen all new
          </button>
        ) : null}
      </div>
      {message ? (
        <p class="rmsg" role="status">
          {message}
        </p>
      ) : null}
      {list}
      {visible.length > INBOX_PREVIEW ? (
        <button type="button" class="more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show fewer" : "Show all " + visible.length}
        </button>
      ) : null}
    </>
  );
}

function Row(props: {
  state: InboxRowState;
  csrf: string;
  send: Send;
  onAct: (s: InboxRowState, status: "kept" | "removed" | "done") => void;
  onUndo: (s: InboxRowState) => void;
  onSeen: (s: InboxRowState) => void;
  onApply: (s: InboxRowState) => void;
  onIgnore: (s: InboxRowState) => void;
  mic?: boolean;
  start?: StartRecording;
  transcribe?: Transcribe;
}) {
  const { state } = props;
  const { row, busy, status } = state;
  const open = status === "open";
  const [changeOpen, setChangeOpen] = useState(false);
  const cls = "irow" + (needsYou(row.type) ? " ask" : "") + (open ? "" : " gone") + (busy ? " busy" : "");
  return (
    <li id={row.anchor} class={cls}>
      <span class={"ilabel ilabel-" + (status === "kept" ? "green" : status === "applied" || status === "undone" ? "blue" : inboxTone(row.type))}>
        {open ? INBOX_LABELS[row.type] : LABEL_AFTER[status]}
      </span>
      <span class="title">{row.title}</span>
      {open && row.question ? <span class="iq">{row.question}</span> : null}
      {row.change ? <span class="ichange">{row.change}</span> : null}
      <span class="imeta">
        {row.who ? (
          <span class="iwho">
            <span class="dot" aria-hidden="true" style={{ background: row.colour }}></span>
            {row.who}
          </span>
        ) : null}
        {row.who && row.where ? " · " : ""}
        {row.where}
      </span>
      {row.source ? <span class="isrc">{row.source}</span> : null}
      {state.message ? (
        <span class="rmsg" role="status">
          {state.message}
        </span>
      ) : null}
      {changeOpen ? (
        <ChangeBox
          kind={row.kind}
          id={row.id}
          title={row.title}
          csrf={props.csrf}
          send={props.send}
          onClose={() => setChangeOpen(false)}
          mic={props.mic}
          start={props.start}
          transcribe={props.transcribe}
        />
      ) : null}
      <div class="ibtns">
        {open && row.keep ? (
          <button type="button" class="btn primary" disabled={busy} aria-label={"Keep: " + row.title} onClick={() => props.onAct(state, "kept")}>
            Keep
          </button>
        ) : null}
        {open && row.remove ? (
          <button type="button" class="btn" disabled={busy} aria-label={"Remove: " + row.title} onClick={() => props.onAct(state, "removed")}>
            Remove
          </button>
        ) : null}
        {open && row.done ? (
          <button type="button" class="btn primary" disabled={busy} aria-label={"Done: " + row.title} onClick={() => props.onAct(state, "done")}>
            Done
          </button>
        ) : null}
        {open && row.type === "suggested" ? (
          <>
            <button type="button" class="btn primary" disabled={busy} aria-label={"Apply change: " + row.title} onClick={() => props.onApply(state)}>
              Apply change
            </button>
            <button type="button" class="btn" disabled={busy} aria-label={"Ignore: " + row.title} onClick={() => props.onIgnore(state)}>
              Ignore
            </button>
          </>
        ) : null}
        {open && row.changeHref && !changeOpen ? (
          <button type="button" class="btn link" disabled={busy} aria-label={"Change: " + row.title} onClick={() => setChangeOpen(true)}>
            Change
          </button>
        ) : null}
        {open && row.seen ? (
          <button type="button" class="btn" disabled={busy} aria-label={"Seen: " + row.title} onClick={() => props.onSeen(state)}>
            Seen
          </button>
        ) : null}
        {state.undo ? (
          <button type="button" class="btn undo" disabled={busy} aria-label={"Undo: " + row.title} onClick={() => props.onUndo(state)}>
            Undo
          </button>
        ) : null}
      </div>
    </li>
  );
}
