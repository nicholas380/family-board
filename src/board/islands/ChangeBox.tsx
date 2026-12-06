/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import { CHANGE_PLACEHOLDER, CHANGE_TEXT_MAX, MESSAGES, UNDO_WINDOW_MS, type ApiResult, type ChangePreview } from "../shared.js";
import type { Send, Transcribe } from "./api.js";
import { canRecord, MicButton, MicPanel, addWords, useMic, type StartRecording } from "./Mic.js";
import { refreshSoon } from "./refresh.js";

/**
 * Changing one item, in its row: type the change, Preview, then Apply or
 * Cancel; after Apply, "Changed." with an Undo for 10 minutes. The service
 * does all the work and every check (board/change.ts); this only shows it.
 *
 * Its form has the class "notebox", so the page doesn't refresh under it
 * while it's open (islands/main.tsx, islands/refresh.ts).
 */

const messageFor = (r: ApiResult) => r.reason || MESSAGES[r.outcome] || MESSAGES.failed!;

/** Puts the Undo in the address, so the message bar still offers it after the page's next refresh. */
function rememberUndo(token: string | null): void {
  if (!(window.history && window.history.replaceState)) return;
  const path = window.location.pathname;
  window.history.replaceState(null, "", token ? path + "?msg=changed&changeundo=" + encodeURIComponent(token) : path);
}

/**
 * A change's preview (before → after), Apply and Cancel; after Apply,
 * "Changed." with an Undo for 10 minutes. Used by the Change button and by
 * a change heard in Home's box (#80). `onFail` gets the message if Apply
 * doesn't go through.
 */
export function ChangeFlow(props: {
  kind: "task" | "event";
  title: string;
  preview: ChangePreview;
  csrf: string;
  send: Send;
  onClose: () => void;
  onFail: (message: string) => void;
}) {
  const { kind, preview, csrf, send } = props;
  const [stage, setStage] = useState<"preview" | "changed" | "undone">("preview");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [undo, setUndo] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  const apply = () => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    send("change-apply", { kind, id: preview.token }, csrf, (result) => {
      setBusy(false);
      if (!result.ok) return props.onFail(messageFor(result));
      const token = result.undo ? result.undo.id : null;
      setStage("changed");
      setUndo(token);
      if (token) {
        rememberUndo(token);
        timer.current = window.setTimeout(() => setUndo(null), UNDO_WINDOW_MS);
      }
      // The row's time, place and title come from the server: refresh the tab soon to show them.
      refreshSoon();
    });
  };

  const putBack = () => {
    if (!undo || busy) return;
    setBusy(true);
    rememberUndo(null);
    send("change-undo", { kind, id: undo }, csrf, (result) => {
      setBusy(false);
      setUndo(null);
      if (!result.ok) return setMessage(messageFor(result));
      setStage("undone");
      refreshSoon();
    });
  };

  if (stage === "changed" || stage === "undone") {
    return (
      <div class="changed" role="status">
        <span class="rmsg">{stage === "changed" ? MESSAGES.changed : "Put back as it was."}</span>
        {message ? <span class="rmsg">{message}</span> : null}
        {undo ? (
          <button type="button" class="btn undo" disabled={busy} aria-label={"Undo the change: " + props.title} onClick={putBack}>
            Undo
          </button>
        ) : null}
        {!undo ? (
          <button type="button" class="btn" onClick={props.onClose}>
            OK
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div class="notebox changebox">
      <ul class="change-lines">
        {preview.lines.map((l) => (
          <li>
            <span class="cl-label">{l.label}</span> {l.from} → <strong>{l.to}</strong>
          </li>
        ))}
      </ul>
      {preview.also ? <span class="noteleft">{preview.also}</span> : null}
      <button type="button" class="btn primary" disabled={busy} onClick={apply}>
        Apply
      </button>
      <button type="button" class="btn" disabled={busy} onClick={props.onClose}>
        Cancel
      </button>
    </div>
  );
}

export function ChangeBox(props: {
  kind: "task" | "event";
  id: string;
  title: string;
  csrf: string;
  send: Send;
  onClose: () => void;
  /** Offer Speak: the words land in the box, and Preview is still the person's to press (#109). */
  mic?: boolean;
  start?: StartRecording;
  transcribe?: Transcribe;
}) {
  const { kind, id, csrf, send } = props;
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [preview, setPreview] = useState<ChangePreview | null>(null);

  const box = useRef<HTMLTextAreaElement>(null);
  const mic = useMic({
    csrf,
    typed: () => box.current,
    onHeard: (words) => setText((t) => addWords(t, words, CHANGE_TEXT_MAX)),
    start: props.start,
    transcribe: props.transcribe,
  });
  const withMic = !!props.mic && (!!props.start || canRecord());

  const typed = text.replace(/^\s+|\s+$/g, "");
  const ask = (e: Event) => {
    e.preventDefault();
    if (!typed || typed.length > CHANGE_TEXT_MAX || busy) return;
    setBusy(true);
    setMessage(null);
    send("change-preview", { kind, id, text: typed }, csrf, (result) => {
      setBusy(false);
      if (!result.ok || !result.preview) return setMessage(messageFor(result));
      setPreview(result.preview);
    });
  };

  if (preview) {
    return (
      <ChangeFlow
        kind={kind}
        title={props.title}
        preview={preview}
        csrf={csrf}
        send={send}
        onClose={props.onClose}
        onFail={(m) => {
          setPreview(null);
          setMessage(m);
        }}
      />
    );
  }

  return (
    <form class="notebox changebox" onSubmit={ask}>
      <label class="sr" for={"change-" + id}>{"Change " + props.title}</label>
      <textarea
        id={"change-" + id}
        ref={box}
        maxLength={CHANGE_TEXT_MAX}
        rows={2}
        placeholder={CHANGE_PLACEHOLDER}
        value={text}
        onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)}
      ></textarea>
      {message ? <span class="rmsg" role="status">{message}</span> : null}
      <button type="submit" class="btn primary" disabled={busy || !typed}>
        {busy ? "Working it out…" : "Preview"}
      </button>
      {withMic ? <MicButton mic={mic} /> : null}
      <button type="button" class="btn" disabled={busy} onClick={props.onClose}>
        Cancel
      </button>
      {withMic ? <MicPanel mic={mic} /> : null}
    </form>
  );
}
