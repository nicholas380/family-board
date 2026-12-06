/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import { MESSAGES, UNDO_WINDOW_MS, type ApiResult, type ConvertPreviewView, type ConvertStartView } from "../shared.js";
import type { Send } from "./api.js";
import { refreshSoon } from "./refresh.js";

/**
 * Making a task into a calendar event, or an event into a task, in its row
 * (#162): the day and times (or Admin, Home or Kids), Preview, then Convert
 * or Cancel; after Convert, "Made into …" with an Undo for 10 minutes. The
 * service does all the work and every check (board/convert.ts); this only
 * shows it. Without JavaScript the row's tray links to /board/convert.
 *
 * It has the class "notebox" while it's asking, so the page doesn't refresh
 * under it (islands/main.tsx, islands/refresh.ts).
 */

const messageFor = (r: ApiResult) => r.reason || MESSAGES[r.outcome] || MESSAGES.failed!;

/** Puts the Undo in the address, so the message bar still offers it after the page's next refresh. */
function rememberUndo(undo: { id: string; kind: string; msg: string } | null): void {
  if (!(window.history && window.history.replaceState)) return;
  const path = window.location.pathname;
  window.history.replaceState(
    null,
    "",
    undo ? path + "?msg=" + undo.msg + "&unconvert=" + encodeURIComponent(undo.id) + "&kind=" + undo.kind : path,
  );
}

export function ConvertBox(props: { kind: "task" | "event"; id: string; title: string; csrf: string; send: Send; onClose: () => void }) {
  const { kind, id, csrf, send } = props;
  const toEvent = kind === "task";
  const [stage, setStage] = useState<"loading" | "form" | "preview" | "converted" | "undone" | "refused">("loading");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [start, setStart] = useState<ConvertStartView | null>(null);
  const [date, setDate] = useState("");
  const [startTime, setStartTime] = useState("");
  const [endTime, setEndTime] = useState("");
  const [preview, setPreview] = useState<ConvertPreviewView | null>(null);
  const [undo, setUndo] = useState<{ id: string; kind: "task" | "event" } | null>(null);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  useEffect(() => {
    send("convert-start", { kind, id }, csrf, (result) => {
      if (!result.ok || !result.convertStart) {
        setMessage(messageFor(result));
        return setStage("refused");
      }
      setStart(result.convertStart);
      setDate(result.convertStart.date || "");
      setStartTime(result.convertStart.startTime || "");
      setStage("form");
    });
  }, []);

  const ask = (fields: Record<string, string>) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    send("convert-preview", { kind, id, ...fields }, csrf, (result) => {
      setBusy(false);
      if (!result.ok || !result.convertPreview) return setMessage(messageFor(result));
      setPreview(result.convertPreview);
      setStage("preview");
    });
  };

  const askForEvent = (e: Event) => {
    e.preventDefault();
    if (!date) return setMessage(MESSAGES["convert-when"]!);
    const fields: Record<string, string> = { date };
    if (startTime) fields.startTime = startTime;
    if (endTime) fields.endTime = endTime;
    ask(fields);
  };

  const convert = () => {
    if (busy || !preview) return;
    setBusy(true);
    setMessage(null);
    send("convert", { kind, id, ...preview.input, stamp: preview.stamp }, csrf, (result) => {
      setBusy(false);
      if (!result.ok) {
        setMessage(messageFor(result));
        // Changed since the preview: ask again from the start.
        if (result.outcome === "stale") setStage("form");
        return;
      }
      setStage("converted");
      const made = result.undo && result.undo.kind ? { id: result.undo.id, kind: result.undo.kind } : null;
      setUndo(made);
      if (made) {
        rememberUndo({ ...made, msg: "converted-" + made.kind });
        timer.current = window.setTimeout(() => setUndo(null), UNDO_WINDOW_MS);
      }
      // It belongs on another tab now: refresh soon to take the row away.
      refreshSoon();
    });
  };

  const putBack = () => {
    if (!undo || busy) return;
    setBusy(true);
    rememberUndo(null);
    send("unconvert", { kind: undo.kind, id: undo.id }, csrf, (result) => {
      setBusy(false);
      setUndo(null);
      if (!result.ok) return setMessage(messageFor(result));
      setStage("undone");
      refreshSoon();
    });
  };

  const cancel = (
    <button type="button" class="btn" disabled={busy} onClick={props.onClose}>
      Cancel
    </button>
  );

  if (stage === "converted" || stage === "undone" || stage === "refused") {
    return (
      <div class="changed" role="status">
        {stage !== "refused" ? (
          <span class="rmsg">{stage === "converted" ? MESSAGES[toEvent ? "converted-event" : "converted-task"] : "Put back as it was."}</span>
        ) : null}
        {message ? <span class="rmsg">{message}</span> : null}
        {undo ? (
          <button type="button" class="btn undo" disabled={busy} aria-label={"Undo: " + props.title} onClick={putBack}>
            Undo
          </button>
        ) : (
          <button type="button" class="btn" onClick={props.onClose}>
            OK
          </button>
        )}
      </div>
    );
  }

  if (stage === "loading") {
    return (
      <div class="notebox changebox" role="status">
        <span class="noteleft">One moment…</span>
        {cancel}
      </div>
    );
  }

  if (stage === "preview" && preview) {
    return (
      <div class="notebox changebox">
        <ul class="change-lines">
          {preview.lines.map((l) => (
            <li>
              <span class="cl-label">{l.label}</span> <strong>{l.value}</strong>
            </li>
          ))}
        </ul>
        <span class="noteleft">{preview.original} You can undo it for 10 minutes.</span>
        {message ? <span class="rmsg" role="status">{message}</span> : null}
        <button type="button" class="btn primary" disabled={busy} onClick={convert}>
          {toEvent ? "Make it an event" : "Make it a task"}
        </button>
        <button type="button" class="btn" disabled={busy} onClick={() => setStage("form")}>
          Back
        </button>
        {cancel}
      </div>
    );
  }

  if (!toEvent) {
    return (
      <div class="picker" role="group" aria-label={"Make " + props.title + " a task in"}>
        <span class="picker-q">Make it a task in</span>
        {(start ? start.projects : []).map((p) => (
          <button type="button" class="btn" disabled={busy} onClick={() => ask({ project: p })}>
            {p}
          </button>
        ))}
        {message ? <span class="rmsg" role="status">{message}</span> : null}
        <button type="button" class="btn icon" aria-label="Close" disabled={busy} onClick={props.onClose}>
          ×
        </button>
      </div>
    );
  }

  return (
    <form class="notebox changebox convertbox" onSubmit={askForEvent}>
      <label>
        Day{" "}
        <input type="date" required value={date} onInput={(e) => setDate((e.currentTarget as HTMLInputElement).value)} />
      </label>
      <label>
        Starts{" "}
        <input type="time" value={startTime} onInput={(e) => setStartTime((e.currentTarget as HTMLInputElement).value)} />
      </label>
      <label>
        Ends{" "}
        <input type="time" value={endTime} onInput={(e) => setEndTime((e.currentTarget as HTMLInputElement).value)} />
      </label>
      <span class="noteleft">Leave the times blank for an all-day event.</span>
      {message ? <span class="rmsg" role="status">{message}</span> : null}
      <button type="submit" class="btn primary" disabled={busy || !date}>
        {busy ? "Working it out…" : "Preview"}
      </button>
      {cancel}
    </form>
  );
}
