/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import { MOVE_PROJECTS } from "../../integrations/types.js";
import { NOTE_MAX, trayActions, type Person } from "../shared.js";
import { ChangeBox } from "./ChangeBox.js";
import { ConvertBox } from "./ConvertBox.js";
import { charactersLeft, cleanNote } from "./note.js";
import type { Transcribe } from "./api.js";
import { canRecord, MicButton, MicPanel, addWords, useMic, type StartRecording } from "./Mic.js";
import type { RowsApi, RowState } from "./rows.js";
import { canSwipe, sideways, SWIPE_LOCK_PX, SWIPE_MIN_PX, swipeAction, swipeLabel } from "./swipe.js";

/**
 * One row, as the server draws it (ItemRow in view.tsx), with the buttons
 * working in place, a swipe for the main action either way (with a label
 * behind the row saying what letting go will do), Note as a box under the
 * title, "I'll do it" as a picker in the row rather than separate pages, and
 * Change as a box in the row (type, Preview, Apply, Undo).
 *
 * Only the tick (or colour mark), and Confirm and × on suggestions, sit on
 * the row itself. The rest (I'll do it, Note, Change, Who's it about, Move
 * to) are in
 * a tray on a line of its own under the row, opened by tapping the title
 * (#151). The list keeps one tray open at a time: `trayOpen` and `onTray`.
 *
 * The row's content sits in .row-slide, which is what moves on a swipe; the
 * label stays put behind it.
 */
export function Row(props: {
  state: RowState;
  api: RowsApi;
  people?: Person[];
  aboutPeople?: Person[];
  mic?: boolean;
  start?: StartRecording;
  transcribe?: Transcribe;
  trayOpen?: boolean;
  onTray?: (open: boolean) => void;
}) {
  const { state, api } = props;
  const { row, busy } = state;
  const people = props.people || [];
  const aboutPeople = props.aboutPeople || [];
  const [noteOpen, setNoteOpen] = useState(false);
  const [noteText, setNoteText] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [ticked, setTicked] = useState<string[]>([]);
  const [changeOpen, setChangeOpen] = useState(false);
  const [convertOpen, setConvertOpen] = useState(false);
  const [dx, setDx] = useState(0);
  const touch = useRef<{ x: number; y: number; dx: number; dy: number; side: boolean | null } | null>(null);
  const picker = useRef<HTMLDivElement>(null);
  const noteBox = useRef<HTMLTextAreaElement>(null);
  const noteMic = useMic({
    csrf: api.csrf,
    typed: () => noteBox.current,
    onHeard: (words) => setNoteText((t) => addWords(t, words, NOTE_MAX)),
    start: props.start,
    transcribe: props.transcribe,
  });
  const withMic = !!props.mic && (!!props.start || canRecord());
  const aboutPicker = useRef<HTMLDivElement>(null);
  const movePicker = useRef<HTMLDivElement>(null);

  // A tap anywhere outside a picker closes it.
  useEffect(() => {
    if (!pickerOpen && !aboutOpen && !moveOpen) return;
    const outside = (e: Event) => {
      const target = e.target as Node;
      if (picker.current && !picker.current.contains(target)) setPickerOpen(false);
      if (aboutPicker.current && !aboutPicker.current.contains(target)) setAboutOpen(false);
      if (movePicker.current && !movePicker.current.contains(target)) setMoveOpen(false);
    };
    document.addEventListener("touchstart", outside, true);
    document.addEventListener("mousedown", outside, true);
    return () => {
      document.removeEventListener("touchstart", outside, true);
      document.removeEventListener("mousedown", outside, true);
    };
  }, [pickerOpen, aboutOpen, moveOpen]);

  if (state.status !== "open") {
    return (
      <li id={row.anchor} class={busy ? "row gone busy" : "row gone"}>
        <div class="row-slide">
          <div class="row-main">
            <span class="title">{row.title}</span>
            {state.message ? <span class="rmsg" role="status">{state.message}</span> : null}
          </div>
          {state.undo ? (
            <button type="button" class="btn undo" disabled={busy} aria-label={"Undo: " + row.title} onClick={() => api.undo(state.key)}>
              Undo
            </button>
          ) : null}
        </div>
      </li>
    );
  }

  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    const still = busy || noteOpen || pickerOpen || aboutOpen || moveOpen || changeOpen || convertOpen || props.trayOpen || !t || e.touches.length > 1;
    touch.current = still ? null : { x: t.clientX, y: t.clientY, dx: 0, dy: 0, side: null };
  };
  const onTouchMove = (e: TouchEvent) => {
    const s = touch.current;
    const t = e.touches[0];
    if (!s || !t) return;
    s.dx = t.clientX - s.x;
    s.dy = t.clientY - s.y;
    // Decide once whether this is a swipe or a scroll, then stick with it.
    if (s.side === null && (Math.abs(s.dx) > SWIPE_LOCK_PX || Math.abs(s.dy) > SWIPE_LOCK_PX)) s.side = sideways(s.dx, s.dy);
    if (!s.side) return;
    if (e.cancelable) e.preventDefault();
    setDx(canSwipe(row, s.dx) ? s.dx : 0);
  };
  const onTouchEnd = () => {
    const s = touch.current;
    touch.current = null;
    setDx(0);
    if (!s || !s.side) return;
    const action = swipeAction(row, s.dx, s.dy);
    if (action) api.act(state.key, action);
  };

  const saveNote = (e: Event) => {
    e.preventDefault();
    const text = cleanNote(noteText);
    if (!text) return;
    setNoteOpen(false);
    api.saveNote(state.key, text, (ok) => {
      if (ok) setNoteText("");
      else setNoteOpen(true);
    });
  };

  // "Who's it about?" (#132): tick each name, then Done. The names now are already ticked.
  const openAbout = () => {
    const now = (row.about || "").toLowerCase().split(/\s*(?:,|&|\band\b)\s*/);
    setTicked(aboutPeople.filter((p) => now.indexOf(p.name.toLowerCase()) >= 0).map((p) => p.name));
    setAboutOpen(true);
  };
  const tick = (name: string) =>
    setTicked((list) => (list.indexOf(name) >= 0 ? list.filter((n) => n !== name) : list.concat([name])));
  const saveAbout = (names: string[]) => {
    setAboutOpen(false);
    api.setAbout(state.key, aboutPeople.filter((p) => names.indexOf(p.name) >= 0));
  };

  const choose = (person: Person | null) => {
    setPickerOpen(false);
    // Choosing who it already is changes nothing.
    if (person && person.name === row.doer) return;
    api.claim(state.key, person);
  };
  const doerLine = (
    <>
      <span class="dot" aria-hidden="true" style={{ background: row.doerColour }}></span>
      {row.doer + "'s doing it"}
    </>
  );

  // The tray (#151): what's behind the title. It shows while none of its boxes or pickers is open.
  const tray = trayActions(row);
  const panelOpen = noteOpen || pickerOpen || aboutOpen || moveOpen || changeOpen || convertOpen;
  // The title opens the tray when there's an action behind it, more of the write-up to read (#200), or the original email (#198).
  const opens = tray.length > 0 || Boolean(row.details) || Boolean(row.original) || Boolean(row.originalFile);
  const trayOpen = !!props.trayOpen && !panelOpen && opens;
  // With the whole write-up open in the tray, the row keeps only its date, so the note isn't there twice.
  const meta = trayOpen && row.details ? (row.metaWhen ?? "") : row.meta;
  const setTray = (open: boolean) => {
    // Tapping the title with a box open closes the box instead.
    if (panelOpen) {
      setNoteOpen(false);
      setPickerOpen(false);
      setAboutOpen(false);
      setMoveOpen(false);
      setChangeOpen(false);
      setConvertOpen(false);
      return;
    }
    if (props.onTray) props.onTray(open);
  };
  /** A tray button: the tray closes and what it opens takes its place. */
  const from = (open: () => void) => {
    if (props.onTray) props.onTray(false);
    open();
  };

  // Who's doing it now: the doer line, or the label when the task is about nobody in particular.
  const current = row.doer || row.who;
  const label = swipeLabel(row, dx);
  const moved = dx ? "translateX(" + dx + "px)" : "";
  const cls =
    "row" +
    (row.proposed ? " proposed" : "") +
    (row.allDay ? " allday" : "") +
    (busy ? " busy" : "") +
    (dx ? " swiping" : "") +
    (Math.abs(dx) >= SWIPE_MIN_PX ? " swipe-ready" : "");
  return (
    <li id={row.anchor} class={cls} onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchEnd}>
      {label ? (
        <span class={"swipe-label " + (dx > 0 ? "left" : "right")} aria-hidden="true">
          {label}
        </span>
      ) : null}
      <div class="row-slide" style={moved ? { transform: moved } : undefined}>
        {row.kind === "task" ? (
          <button type="button" class="tick" disabled={busy} aria-label={"Done: " + row.title} onClick={() => api.act(state.key, "complete")}></button>
        ) : (
          <span class="evmark" aria-hidden="true" style={{ background: row.colour }}></span>
        )}
        <div class="row-main">
          {opens ? (
            <button type="button" class="title tap" aria-expanded={trayOpen ? "true" : "false"} disabled={busy} onClick={() => setTray(!trayOpen)}>
              {row.title}
            </button>
          ) : (
            <span class="title">{row.title}</span>
          )}
          {meta ? <span class={row.late ? "meta late" : "meta"}>{meta}</span> : null}
          {row.doer && row.claimed && row.claimHref && people.length > 0 ? (
            <button type="button" class="doer tap" disabled={busy} aria-label={row.doer + "'s doing it. Change who"} onClick={() => setPickerOpen(true)}>
              {doerLine}
            </button>
          ) : row.doer ? (
            <span class="doer">{doerLine}</span>
          ) : null}
          {row.notes.map((n) => (
            <span class="bnote">Note: {n}</span>
          ))}
          {state.message ? (
            <span class="rmsg" role="status">
              {state.message}
            </span>
          ) : null}
          {state.undo && (state.undo.action === "unabout" || state.undo.action === "unmove") ? (
            <button type="button" class="btn undo" disabled={busy} aria-label={"Undo: " + row.title} onClick={() => api.undo(state.key)}>
              Undo
            </button>
          ) : null}
          {changeOpen ? (
            <ChangeBox kind={row.kind} id={row.id} title={row.title} csrf={api.csrf} send={api.send} onClose={() => setChangeOpen(false)} mic={withMic} start={props.start} transcribe={props.transcribe} />
          ) : null}
          {convertOpen ? (
            <ConvertBox kind={row.kind} id={row.id} title={row.title} csrf={api.csrf} send={api.send} onClose={() => setConvertOpen(false)} />
          ) : null}
          {noteOpen ? (
            <form class="notebox" onSubmit={saveNote}>
              <label class="sr" for={"note-" + row.anchor}>{"Note on " + row.title}</label>
              <textarea
                id={"note-" + row.anchor}
                ref={noteBox}
                maxLength={NOTE_MAX}
                rows={3}
                value={noteText}
                onInput={(e) => setNoteText((e.currentTarget as HTMLTextAreaElement).value)}
              ></textarea>
              <span class="noteleft">{charactersLeft(noteText)}</span>
              <button type="submit" class="btn primary" disabled={busy || !cleanNote(noteText)}>
                Save note
              </button>
              {withMic ? <MicButton mic={noteMic} /> : null}
              <button type="button" class="btn" onClick={() => setNoteOpen(false)}>
                Cancel
              </button>
              {withMic ? <MicPanel mic={noteMic} /> : null}
            </form>
          ) : null}
        </div>
        {row.who ? (
          <span class="who">
            {(row.whoColours && row.whoColours.length > 1 ? row.whoColours : [row.colour]).map((c, i) => (
              <span key={i} class="dot" aria-hidden="true" style={{ background: c }}></span>
            ))}
            {row.who}
          </span>
        ) : null}
        {row.confirm ? (
          <button type="button" class="btn primary" disabled={busy} onClick={() => api.act(state.key, "confirm")}>
            Confirm
          </button>
        ) : null}
        {row.dismiss ? (
          <button type="button" class="btn icon" disabled={busy} aria-label={"Dismiss: " + row.title} onClick={() => api.act(state.key, "dismiss")}>
            ×
          </button>
        ) : null}
        {row.delete ? (
          <button type="button" class="btn icon del" disabled={busy} aria-label={"Delete: " + row.title} onClick={() => api.act(state.key, "delete")}>
            ×
          </button>
        ) : null}
        {trayOpen ? (
          <div class="tray" role="group" aria-label={"What to do with " + row.title}>
            {row.source ? <span class="source">{row.source}</span> : null}
            {row.details ? <p class="details">{row.details}</p> : null}
            <div class="tray-btns">
            {row.original ? (
              // A plain link to a page of its own (#198): the email as text, and its attachments.
              <a class="btn link" href={row.original.href} aria-label={row.original.label + ": " + row.title}>
                {row.original.label}
              </a>
            ) : null}
            {row.originalFile ? (
              // The shared PDF or picture, kept for the board (#199): a page of its own.
              <a class="btn link" href={row.originalFile.href} aria-label={row.originalFile.label + ": " + row.title}>
                {row.originalFile.label}
              </a>
            ) : null}
            {tray.map((a) =>
              a === "claim" ? (
                people.length > 0 ? (
                  <button type="button" class="btn" aria-label={row.claimed ? "Change who's doing it: " + row.title : undefined} onClick={() => from(() => setPickerOpen(true))}>
                    {row.claimed ? "Change who" : "I'll do it"}
                  </button>
                ) : (
                  <a class="btn link" href={row.claimHref!}>
                    {row.claimed ? "Change who" : "I'll do it"}
                  </a>
                )
              ) : a === "note" ? (
                <button type="button" class="btn" aria-label={"Add a note: " + row.title} onClick={() => from(() => setNoteOpen(true))}>
                  Note
                </button>
              ) : a === "change" ? (
                <button type="button" class="btn" aria-label={"Change: " + row.title} onClick={() => from(() => setChangeOpen(true))}>
                  Change
                </button>
              ) : a === "move" ? (
                <button type="button" class="btn" aria-label={"Move to: " + row.title} onClick={() => from(() => setMoveOpen(true))}>
                  Move to
                </button>
              ) : a === "convert" ? (
                // In the row (#162): the day or project, a preview, then Convert.
                <button type="button" class="btn" aria-label={(row.kind === "task" ? "Make it an event: " : "Make it a task: ") + row.title} onClick={() => from(() => setConvertOpen(true))}>
                  {row.kind === "task" ? "Make it an event" : "Make it a task"}
                </button>
              ) : aboutPeople.length > 0 ? (
                <button type="button" class="btn" aria-label={"Who's it about: " + row.title} onClick={() => from(openAbout)}>
                  Who's it about
                </button>
              ) : (
                <a class="btn link" href={row.aboutHref!} aria-label={"Who's it about: " + row.title}>
                  Who's it about
                </a>
              ),
            )}
            </div>
          </div>
        ) : null}
        {/* The pickers get a line of their own under the row (#140), so they lay out the same on every row. */}
        {pickerOpen ? (
          <div class="picker" ref={picker} role="group" aria-label={"Who's doing " + row.title + "?"}>
            <span class="picker-q">Who's doing it?</span>
            {people.map((p) => (
              <button type="button" class="btn person" aria-pressed={row.claimed && p.name === current ? "true" : "false"} onClick={() => choose(p)}>
                <span class="dot" aria-hidden="true" style={{ background: p.colour }}></span>
                {p.name}
              </button>
            ))}
            {row.claimed ? (
              <button type="button" class="btn person" onClick={() => choose(null)}>
                Nobody
              </button>
            ) : null}
            <button type="button" class="btn icon" aria-label="Close" onClick={() => setPickerOpen(false)}>
              ×
            </button>
          </div>
        ) : null}
        {moveOpen ? (
          <div class="picker" ref={movePicker} role="group" aria-label={"Move " + row.title + " to"}>
            <span class="picker-q">Move to</span>
            {MOVE_PROJECTS.map((p) => (
              <button
                key={p}
                type="button"
                class="btn person"
                aria-pressed={p === row.project ? "true" : "false"}
                onClick={() => {
                  setMoveOpen(false);
                  api.move(state.key, p);
                }}
              >
                {p}
              </button>
            ))}
            <button type="button" class="btn icon" aria-label="Close" onClick={() => setMoveOpen(false)}>
              ×
            </button>
          </div>
        ) : null}
        {aboutOpen ? (
          <div class="picker" ref={aboutPicker} role="group" aria-label={"Who's " + row.title + " about?"}>
            <span class="picker-q">Who's it about?</span>
            {aboutPeople.map((p) => (
              <button key={p.name} type="button" class="btn person" aria-pressed={ticked.indexOf(p.name) >= 0 ? "true" : "false"} onClick={() => tick(p.name)}>
                <span class="dot" aria-hidden="true" style={{ background: p.colour }}></span>
                {p.name}
              </button>
            ))}
            <button type="button" class="btn person" onClick={() => saveAbout([])}>
              Nobody in particular
            </button>
            <button type="button" class="btn primary" onClick={() => saveAbout(ticked)}>
              Done
            </button>
            <button type="button" class="btn icon" aria-label="Close" onClick={() => setAboutOpen(false)}>
              ×
            </button>
          </div>
        ) : null}
      </div>
    </li>
  );
}
