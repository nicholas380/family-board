/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import { ADD_TEXT_MAX, DRAFT_ID, MESSAGES, TAB_ADD, addedLine, type ApiResult, type TabAddKind, type TabAddPreview } from "../shared.js";
import { ADD_TIMEOUT_MS, LINE_MS } from "./AddBox.js";
import { sendAction, type Send, type Transcribe } from "./api.js";
import { canRecord, MicButton, MicPanel, useMic, type StartRecording } from "./Mic.js";
import { refreshSoon } from "./refresh.js";

/**
 * The add box at the top of the Calendar and Tasks tabs (#144), in place of
 * the plain form. Add (or Add under the mic's "Heard: …") asks the server
 * what the words make (tab-add-preview); nothing is saved yet. The preview
 * lists each item with Add and Cancel, and only its Add saves them
 * (tab-add-apply). Then the box is cleared, a line says what was added, and
 * the tab refreshes in place. If nothing could be made of the words (an
 * event with no date, say), the reason shows and the words stay.
 *
 * The preview has the class "notebox" and the line "addline", so the
 * board's refresh waits while either shows (see main.tsx). Half-typed words
 * live in this module too, so a page swap doesn't lose them.
 */

const drafts: Partial<Record<TabAddKind, string>> = {};

/** For tests: forget the words. */
export function resetTabAdd(): void {
  delete drafts.event;
  delete drafts.task;
}

const messageFor = (r: ApiResult) => r.reason || MESSAGES[r.outcome] || MESSAGES.failed!;

export function TabAddBox(props: { csrf: string; kind: TabAddKind; mic?: boolean; send?: Send; start?: StartRecording; transcribe?: Transcribe }) {
  const send = props.send || sendAction;
  const tab = TAB_ADD[props.kind];
  const [text, setText] = useState(drafts[props.kind] || "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [preview, setPreview] = useState<TabAddPreview | null>(null);
  const [lines, setLines] = useState<string[] | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<number | null>(null);
  const mic = useMic({ csrf: props.csrf, typed: () => input.current, start: props.start, transcribe: props.transcribe });
  const withMic = !!props.mic && (!!props.start || canRecord());
  const typed = text.replace(/\s+/g, " ").replace(/^ | $/g, "");

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const setDraft = (words: string) => {
    drafts[props.kind] = words;
    setText(words);
  };

  /** Asks what the words make. `done(true)` once there's a preview. */
  const check = (words: string, done?: (ok: boolean) => void) => {
    if (busy || !words || words.length > ADD_TEXT_MAX) return;
    setBusy(true);
    setMessage(null);
    setLines(null);
    send(
      "tab-add-preview",
      { kind: props.kind, text: words },
      props.csrf,
      (r) => {
        setBusy(false);
        if (!r.ok || !r.tabAdd) {
          setMessage(messageFor(r));
          if (done) done(false);
          return;
        }
        // Words from the mic go in the box, so Cancel leaves them there to fix.
        setDraft(words);
        setPreview(r.tabAdd);
        if (done) done(true);
      },
      { timeoutMs: ADD_TIMEOUT_MS },
    );
  };

  const add = () => {
    if (!preview || busy) return;
    setBusy(true);
    send("tab-add-apply", { id: preview.token }, props.csrf, (r) => {
      setBusy(false);
      setPreview(null);
      if (!r.ok || !r.added || r.added.length === 0) {
        setMessage(messageFor(r));
        return;
      }
      if (r.reason) setMessage(r.reason);
      setDraft("");
      if (input.current) input.current.blur();
      setLines(r.added.map(addedLine));
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setLines(null), LINE_MS);
      refreshSoon();
    });
  };

  return (
    <form
      method="post"
      action="/board/tab-add"
      class="addbar"
      onSubmit={(e) => {
        e.preventDefault();
        check(typed);
      }}
    >
      <label for={DRAFT_ID} id="h-add" class="addlabel">
        {tab.label}
      </label>
      <input
        ref={input}
        id={DRAFT_ID}
        type="text"
        name="text"
        maxLength={ADD_TEXT_MAX}
        placeholder={tab.placeholder}
        autocomplete="off"
        value={text}
        disabled={!!preview}
        onInput={(e) => setDraft((e.currentTarget as HTMLInputElement).value)}
      />
      <button type="submit" class="btn primary" disabled={busy || !typed || !!preview}>
        {busy && !preview ? "Checking…" : "Add"}
      </button>
      {withMic ? <MicButton mic={mic} /> : null}
      {withMic ? <MicPanel mic={mic} busy={busy} add={check} /> : null}
      {message ? (
        <span class="rmsg addmsg" role="status">
          {message}
        </span>
      ) : null}
      {preview ? (
        <div class="notebox tabadd" role="group" aria-label="Check before adding">
          <ul class="tabadd-items">
            {preview.items.map((item) => (
              <li>
                <strong>{item.title}</strong>
                {item.lines.map((l) => (
                  <span class="meta">{" · " + l}</span>
                ))}
              </li>
            ))}
          </ul>
          <button type="button" class="btn primary" disabled={busy} onClick={add}>
            {busy ? "Adding…" : "Add"}
          </button>
          <button type="button" class="btn" disabled={busy} onClick={() => setPreview(null)}>
            Cancel
          </button>
        </div>
      ) : null}
      {lines ? (
        <ul class="addline" role="status">
          {lines.map((l) => (
            <li>{l}</li>
          ))}
        </ul>
      ) : null}
    </form>
  );
}
