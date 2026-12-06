import { useEffect, useRef, useState } from "preact/hooks";
import { MESSAGES, UNDO_WINDOW_MS, whoAndDoer, type ApiResult, type Person, type RowView, type UndoAction } from "../shared.js";
import type { Send } from "./api.js";
import { refreshSoon } from "./refresh.js";
import type { RowAction } from "./swipe.js";
import { announceTick } from "./ticks.js";

/**
 * The state behind a list of rows, shared by the items and Shopping islands.
 *
 * Every action shows its result straight away (optimistic), then sends it.
 * If the server says no, the row goes back to how it was, with the board's
 * usual message for that outcome. Nothing here decides what's allowed: the
 * server does, with the same checks as the forms.
 */

export type RowStatus = "open" | "done" | "dismissed" | "deleted";

export interface RowState {
  /** Stable across ID changes (a restored Shopping item comes back with a new ID). */
  key: number;
  row: RowView;
  status: RowStatus;
  /** An action is on its way: buttons are off. */
  busy: boolean;
  message: string | null;
  undo: UndoAction | null;
  /** How long the Undo has left, for deleted items the server sent (ms). */
  undoLeft?: number;
  /** "Who's it about?" or Move's Undo: the row as it was before, to put back (#132, #168). */
  prior?: RowView;
}

let nextKey = 1;
export function rowState(row: RowView, extra: Partial<RowState> = {}): RowState {
  return { key: nextKey++, row, status: "open", busy: false, message: null, undo: null, ...extra };
}

const messageFor = (r: ApiResult) => MESSAGES[r.outcome] || MESSAGES.failed!;

/**
 * Puts a tick's Undo in the address, as the plain board does, so it's still
 * offered (in the message bar) after the page's next refresh.
 */
function rememberUndo(id: string | null): void {
  if (!(window.history && window.history.replaceState)) return;
  const path = window.location.pathname;
  window.history.replaceState(null, "", id ? path + "?msg=done&undo=" + encodeURIComponent(id) : path);
}

export interface RowsApi {
  rows: RowState[];
  act: (key: number, action: RowAction) => void;
  undo: (key: number) => void;
  /** "I'll do it" for someone, or null for nobody (#110): shows it on the row at once (as the doer, keeping who it's about), back as it was if refused. */
  claim: (key: number, person: Person | null) => void;
  /** "Who's it about?" for an event (#132): `names` is everyone ticked, none meaning nobody in particular. Shown at once, back as it was if refused, with an Undo for 10 minutes. */
  setAbout: (key: number, names: Person[]) => void;
  /** Moves a task to Admin, Home or Kids (#168). Shown at once, back as it was if refused, with an Undo for 10 minutes. */
  move: (key: number, project: string) => void;
  /** Adds a note. `done(true)` when it's saved, `done(false)` if not (the box stays open). */
  saveNote: (key: number, text: string, done: (ok: boolean) => void) => void;
  /** Adds a row (Shopping), then calls `send` to save it; the row is removed again if that fails. */
  insert: (state: RowState, at: number, save: (done: (ok: boolean, id?: string) => void) => void) => void;
  /** For parts of a row that talk to the service themselves (Change). */
  csrf: string;
  send: Send;
}

/**
 * A row once `person` has said "I'll do it", worked out as the server will
 * on the next refresh. A claimable row has no assignee, so its label is who
 * it's about: that stays, and the person becomes the doer. If it's about
 * nobody, or about them, they become the label instead.
 */
export function claimedRow(row: RowView, person: Person): RowView {
  const { who, doer } = whoAndDoer(row.about, person.name);
  return {
    ...row,
    who,
    colour: who === row.about ? row.aboutColour : person.colour,
    doer,
    doerColour: doer ? person.colour : "",
    claimed: true,
  };
}

/** A row once nobody's doing it: back to who it's about, and "I'll do it" shows again (#110). */
export function releasedRow(row: RowView): RowView {
  return {
    ...row,
    who: row.about,
    colour: row.about ? row.aboutColour : "",
    doer: null,
    doerColour: "",
    claimed: false,
  };
}

/** A row once an event is about `names`, as the server will draw it on the next refresh. */
export function aboutRow(row: RowView, names: Person[]): RowView {
  const label = names.map((n) => n.name).join(", ") || null;
  const first = names[0];
  return {
    ...row,
    who: label,
    colour: first ? first.colour : "",
    whoColours: names.map((n) => n.colour),
    about: label,
    aboutColour: first ? first.colour : "",
  };
}

export function useRows(initial: () => RowState[], csrf: string, send: Send): RowsApi {
  const [rows, setRows] = useState<RowState[]>(initial);
  const timers = useRef<number[]>([]);
  useEffect(() => {
    rows.forEach((r) => {
      if (r.status === "deleted" && r.undo) expireLater(r.key, r.undo, r.undoLeft || UNDO_WINDOW_MS);
    });
    return () => timers.current.forEach((t) => clearTimeout(t));
  }, []);

  const patch = (key: number, change: (r: RowState) => Partial<RowState>) =>
    setRows((list) => list.map((r) => (r.key === key ? { ...r, ...change(r) } : r)));
  const remove = (key: number) => setRows((list) => list.filter((r) => r.key !== key));
  const find = (key: number): RowState | null => {
    for (let i = 0; i < rows.length; i++) if (rows[i]!.key === key) return rows[i]!;
    return null;
  };

  /** After 10 minutes the Undo goes; a deleted Shopping item's line goes with it. */
  function expireLater(key: number, undo: RowState["undo"], ms: number) {
    timers.current.push(
      window.setTimeout(() => {
        setRows((list) =>
          list
            .filter((r) => !(r.key === key && r.status === "deleted" && r.undo === undo))
            .map((r) => (r.key === key && r.undo === undo ? { ...r, undo: null } : r)),
        );
      }, ms),
    );
  }

  function act(key: number, action: RowAction) {
    const before = find(key);
    if (!before || before.busy || before.status !== "open") return;
    const body = { kind: before.row.kind, id: before.row.id };
    const failed = (result: ApiResult) => patch(key, () => ({ ...before, message: messageFor(result) }));

    if (action === "confirm") {
      patch(key, (r) => ({ busy: true, message: "Confirmed.", row: { ...r.row, proposed: false, confirm: false, dismiss: false } }));
      send("confirm", body, csrf, (result) => {
        if (!result.ok) return failed(result);
        if (result.outcome === "already-done") return patch(key, () => ({ busy: false, status: "done", message: MESSAGES["already-done"]! }));
        patch(key, () => ({ busy: false }));
        // It belongs elsewhere now (out of Needs sorting): refresh the tab soon to move it.
        refreshSoon();
      });
      return;
    }

    const status: RowStatus = action === "complete" ? "done" : action === "dismiss" ? "dismissed" : "deleted";
    const said = action === "complete" ? MESSAGES.done! : action === "dismiss" ? "Dismissed." : MESSAGES.deleted!;
    patch(key, () => ({ status, busy: true, message: said, undo: null }));
    send(action, body, csrf, (result) => {
      if (!result.ok) return failed(result);
      if (action === "complete") announceTick({ id: body.id, done: true });
      if (result.outcome === "already-done") return patch(key, () => ({ busy: false, status: "done", message: MESSAGES["already-done"]! }));
      const undo = result.undo || null;
      patch(key, () => ({ busy: false, undo }));
      if (undo) {
        expireLater(key, undo, UNDO_WINDOW_MS);
        if (undo.action === "undo") rememberUndo(undo.id);
      }
    });
  }

  function undo(key: number) {
    const before = find(key);
    if (!before || before.busy || !before.undo) return;
    const { action, id, kind } = before.undo;
    const prior = before.prior;
    const putBack = (action === "unabout" || action === "unmove") && prior;
    patch(key, () => ({ status: "open", busy: true, message: null, undo: null, ...(putBack ? { row: prior } : {}) }));
    if (action === "undo") rememberUndo(null);
    send(action, { kind: kind || "task", id }, csrf, (result) => {
      if (!result.ok) {
        const message =
          result.outcome === "stale" && action === "unabout"
            ? MESSAGES["about-stale"]!
            : result.outcome === "stale" && action === "unmove"
              ? MESSAGES["move-stale"]!
              : messageFor(result);
        return patch(key, () => ({ ...before, undo: null, message }));
      }
      if (action === "undo") announceTick({ id, done: false });
      // A restored Shopping item is a new task, with a new ID.
      patch(key, (r) => ({ busy: false, row: result.id ? { ...r.row, id: result.id } : r.row }));
    });
  }

  function setAbout(key: number, names: Person[]) {
    const before = find(key);
    if (!before || before.busy || before.status !== "open" || !before.row.aboutHref) return;
    patch(key, (r) => ({ busy: true, message: null, undo: null, row: aboutRow(r.row, names) }));
    send("about", { kind: before.row.kind, id: before.row.id, names: names.map((n) => n.name).join(",") }, csrf, (result) => {
      if (!result.ok) return patch(key, () => ({ ...before, message: messageFor(result) }));
      const undo = result.undo || null;
      patch(key, () => ({
        busy: false,
        undo,
        prior: before.row,
        message: result.outcome === "nothing-to-do" ? MESSAGES["nothing-to-do"]! : MESSAGES.about!,
      }));
      if (undo) expireLater(key, undo, UNDO_WINDOW_MS);
    });
  }

  function move(key: number, project: string) {
    const before = find(key);
    if (!before || before.busy || before.status !== "open" || !before.row.moveHref || before.row.project === project) return;
    patch(key, (r) => ({ busy: true, message: null, undo: null, row: { ...r.row, project } }));
    send("move", { kind: "task", id: before.row.id, project }, csrf, (result) => {
      if (!result.ok) return patch(key, () => ({ ...before, message: messageFor(result) }));
      const undo = result.undo || null;
      patch(key, () => ({
        busy: false,
        undo,
        prior: before.row,
        message: result.outcome === "nothing-to-do" ? MESSAGES["nothing-to-do"]! : MESSAGES["moved-" + project.toLowerCase()] || null,
      }));
      if (undo) expireLater(key, undo, UNDO_WINDOW_MS);
    });
  }

  function claim(key: number, person: Person | null) {
    const before = find(key);
    if (!before || before.busy || before.status !== "open" || !before.row.claimHref) return;
    patch(key, (r) => ({ busy: true, message: null, row: person ? claimedRow(r.row, person) : releasedRow(r.row) }));
    const body: Record<string, string> = person ? { name: person.name } : { release: "1" };
    send("claim", { kind: before.row.kind, id: before.row.id, ...body }, csrf, (result) => {
      if (!result.ok) return patch(key, () => ({ ...before, message: messageFor(result) }));
      patch(key, () => ({ busy: false, message: person ? person.name + " is doing this." : "Nobody's doing this now." }));
    });
  }

  function saveNote(key: number, text: string, done: (ok: boolean) => void) {
    const before = find(key);
    if (!before || before.busy) return done(false);
    patch(key, (r) => ({ busy: true, message: null, row: { ...r.row, notes: r.row.notes.concat([text]) } }));
    send("note", { kind: before.row.kind, id: before.row.id, text }, csrf, (result) => {
      if (!result.ok) {
        patch(key, () => ({ ...before, message: messageFor(result) }));
        return done(false);
      }
      patch(key, () => ({ busy: false, message: "Note added." }));
      done(true);
    });
  }

  function insert(state: RowState, at: number, save: (done: (ok: boolean, id?: string) => void) => void) {
    setRows((list) => list.slice(0, at).concat([{ ...state, busy: true }], list.slice(at)));
    save((ok, id) => {
      if (!ok || !id) return remove(state.key);
      patch(state.key, (r) => ({ busy: false, row: { ...r.row, id } }));
    });
  }

  return { rows, act, undo, claim, setAbout, move, saveNote, insert, csrf, send };
}
