/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import { ADD_PLACEHOLDER, ADD_TEXT_MAX, DRAFT_ID, MESSAGES, addedLine, type AddedItem, type ApiResult, type HeardChoice } from "../shared.js";
import { ChangeFlow } from "./ChangeBox.js";
import { sendAction, type Send, type Transcribe } from "./api.js";
import { canRecord, MicButton, MicPanel, useMic, type StartRecording } from "./Mic.js";
import { refreshSoon } from "./refresh.js";

/**
 * Home's "Say or type what to add" box, sent without leaving the page
 * (POST /board/api/actions/voice-add). After an add the box is cleared and a
 * line under it says where each thing went ("Loo roll → Shopping"), fading
 * after LINE_MS. Anything that isn't Shopping refreshes Home in place soon
 * after (as Keep does), so a new Inbox row appears; a Shopping-only add
 * moves nothing. If the add fails, the words stay with the message.
 *
 * The line and half-typed words live in this module, not only the
 * component, so they come back when the board swaps the page in place and
 * mounts the island again. While the line shows, the minute's reload waits
 * (fbIslands.busy() looks for .addline, see main.tsx).
 *
 * The mic (#78) sits by Add when the server offers it and the browser can
 * record: what it heard goes through the same `submit`, with the same line.
 * Shopping uses `useAdd` for its mic too, with a line of its own ("place").
 *
 * If the words change something on the board (#80), the server answers
 * with `choices`: one item shows the Change button's preview, Apply and
 * Undo (ChangeFlow); several show "Which one?" first. Nothing changes until
 * Apply. The panel has the class "notebox", so the page doesn't refresh
 * under it. Shopping sends place "shopping" and is told to use Home.
 */

export const LINE_MS = 30_000;
/** The fade at the end, matching .addline.fade's transition. */
export const FADE_MS = 1_000;
/** A typed add runs Claude with the board's long budget (up to 55 s), so it waits longer than other actions. */
export const ADD_TIMEOUT_MS = 60_000;

/** The line showing on each place (Home's box, Shopping's mic), so it outlasts a page swap. */
const shownAt: Record<string, { lines: string[]; until: number } | undefined> = {};
let draft = "";

/** For tests: forget the lines and the words. */
export function resetAddBox(): void {
  for (const k in shownAt) delete shownAt[k];
  draft = "";
}

/** Home refreshes for anything that isn't Shopping: Shopping isn't in Home's lists or the Inbox. */
const notShopping = (added: AddedItem[]) => added.some((a) => a.where !== "Shopping");

const messageFor = (r: ApiResult) => r.reason || MESSAGES[r.outcome] || MESSAGES.failed!;

export function useAdd(csrf: string, send: Send, place = "home", refreshFor: (added: AddedItem[]) => boolean = notShopping) {
  const shown = () => {
    const s = shownAt[place];
    return s && s.until > Date.now() ? s : null;
  };
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [lines, setLines] = useState<string[] | null>(() => {
    const s = shown();
    return s ? s.lines : null;
  });
  const [fading, setFading] = useState(false);
  const [choices, setChoices] = useState<HeardChoice[] | null>(null);
  const timers = useRef<number[]>([]);

  const clearTimers = () => {
    for (const t of timers.current) clearTimeout(t);
    timers.current = [];
  };
  /** Shows the line until `until`, fading at the end. */
  const showUntil = (next: string[], until: number) => {
    clearTimers();
    setLines(next);
    setFading(false);
    const left = until - Date.now();
    timers.current.push(window.setTimeout(() => setFading(true), Math.max(0, left - FADE_MS)));
    timers.current.push(
      window.setTimeout(() => {
        delete shownAt[place];
        setLines(null);
        setFading(false);
      }, Math.max(0, left)),
    );
  };
  useEffect(() => {
    const s = shown();
    if (s) showUntil(s.lines, s.until);
    return clearTimers;
  }, []);

  /** Adds what was typed or said. `done(true)` once it's saved. */
  const submit = (text: string, done?: (ok: boolean) => void) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    setChoices(null);
    send(
      "voice-add",
      place === "shopping" ? { text, place } : { text },
      csrf,
      (result) => {
        setBusy(false);
        const added: AddedItem[] = result.added || [];
        const heard = result.choices && result.choices.length ? result.choices : null;
        if (!result.ok || (added.length === 0 && !heard)) {
          setMessage(messageFor(result));
          if (done) done(false);
          return;
        }
        // Added, and a change that went no further ("I couldn't find that"): say both.
        if (result.reason) setMessage(result.reason);
        if (heard) setChoices(heard);
        if (added.length) {
          const s = { lines: added.map(addedLine), until: Date.now() + LINE_MS };
          shownAt[place] = s;
          showUntil(s.lines, s.until);
        }
        if (done) done(true);
        if (added.length && refreshFor(added)) refreshSoon();
      },
      { timeoutMs: ADD_TIMEOUT_MS },
    );
  };

  return { busy, message, lines, fading, submit, choices, closeChoices: () => setChoices(null) };
}

/** A change heard in the box: "Which one?" if it could be several items, then its preview, Apply and Undo. */
export function HeardChange(props: { choices: HeardChoice[]; csrf: string; send: Send; onClose: () => void }) {
  const [picked, setPicked] = useState<HeardChoice | null>(props.choices.length === 1 ? props.choices[0]! : null);
  const [failed, setFailed] = useState<string | null>(null);

  if (failed) {
    return (
      <div class="notebox changebox heard" role="status">
        <span class="rmsg">{failed}</span>
        <button type="button" class="btn" onClick={props.onClose}>
          OK
        </button>
      </div>
    );
  }
  if (picked) {
    return (
      <div class="heard">
        <span class="heard-item">
          <strong>{picked.title}</strong>
          {picked.when ? " · " + picked.when : ""}
        </span>
        <ChangeFlow
          kind={picked.kind}
          title={picked.title}
          preview={picked.preview}
          csrf={props.csrf}
          send={props.send}
          onClose={props.onClose}
          onFail={setFailed}
        />
      </div>
    );
  }
  return (
    <div class="notebox changebox heard">
      <span class="heard-item">Which one?</span>
      <ul class="heard-choices">
        {props.choices.map((c) => (
          <li>
            <button type="button" class="btn" onClick={() => setPicked(c)}>
              {c.title}
              {c.when ? " · " + c.when : ""}
            </button>
          </li>
        ))}
      </ul>
      <button type="button" class="btn" onClick={props.onClose}>
        Cancel
      </button>
    </div>
  );
}

export function AddBox(props: { csrf: string; mic?: boolean; send?: Send; start?: StartRecording; transcribe?: Transcribe }) {
  const send = props.send || sendAction;
  const add = useAdd(props.csrf, send);
  const [text, setText] = useState(draft);
  const input = useRef<HTMLInputElement>(null);
  const mic = useMic({ csrf: props.csrf, typed: () => input.current, start: props.start, transcribe: props.transcribe });
  const withMic = !!props.mic && (!!props.start || canRecord());
  const typed = text.replace(/\s+/g, " ").replace(/^ | $/g, "");

  const onSubmit = (e: Event) => {
    e.preventDefault();
    if (!typed || typed.length > ADD_TEXT_MAX) return;
    add.submit(typed, (ok) => {
      if (!ok) return;
      draft = "";
      setText("");
      // Off the box, so the keyboard goes and Home can refresh (it waits while a box has focus).
      if (input.current) input.current.blur();
    });
  };

  return (
    <form method="post" action="/board/voice-add" class="addbar" onSubmit={onSubmit}>
      <label for={DRAFT_ID} id="h-add" class="addlabel">
        Say or type what to add
      </label>
      <input
        ref={input}
        id={DRAFT_ID}
        type="text"
        name="text"
        maxLength={ADD_TEXT_MAX}
        placeholder={ADD_PLACEHOLDER}
        autocomplete="off"
        value={text}
        onInput={(e) => {
          draft = (e.currentTarget as HTMLInputElement).value;
          setText(draft);
        }}
      />
      <button type="submit" class="btn primary" disabled={add.busy || !typed}>
        {add.busy ? "Adding…" : "Add"}
      </button>
      {withMic ? <MicButton mic={mic} /> : null}
      {withMic ? <MicPanel mic={mic} busy={add.busy} add={add.submit} /> : null}
      {add.message ? (
        <span class="rmsg addmsg" role="status">
          {add.message}
        </span>
      ) : null}
      {add.lines ? (
        <ul class={add.fading ? "addline fade" : "addline"} role="status">
          {add.lines.map((l) => (
            <li>{l}</li>
          ))}
        </ul>
      ) : null}
      {add.choices ? <HeardChange choices={add.choices} csrf={props.csrf} send={send} onClose={add.closeChoices} /> : null}
    </form>
  );
}
