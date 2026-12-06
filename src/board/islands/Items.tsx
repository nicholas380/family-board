/** @jsxImportSource preact */
import { useState } from "preact/hooks";
import type { ItemsProps } from "../shared.js";
import { sendAction, type Send, type Transcribe } from "./api.js";
import type { StartRecording } from "./Mic.js";
import { Row } from "./Row.js";
import { rowState, useRows } from "./rows.js";

/** The "items" island: one list of task and event rows (Home and Tasks). */
export function Items(props: ItemsProps & { send?: Send; start?: StartRecording; transcribe?: Transcribe }) {
  const api = useRows(() => props.rows.map((r) => rowState(r)), props.csrf, props.send || sendAction);
  // One row's tray open at a time (#151): opening another closes this one.
  const [tray, setTray] = useState<number | null>(null);
  if (api.rows.length === 0) return <p class="empty">{props.empty}</p>;
  return (
    <ul class="rows">
      {api.rows.map((s) => (
        <Row
          key={s.key}
          state={s}
          api={api}
          people={props.people}
          aboutPeople={props.aboutPeople}
          mic={props.mic}
          start={props.start}
          transcribe={props.transcribe}
          trayOpen={tray === s.key}
          onTray={(open) => setTray(open ? s.key : null)}
        />
      ))}
    </ul>
  );
}
