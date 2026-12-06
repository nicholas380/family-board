/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import { ADD_TEXT_MAX, MIC_MAX_SECONDS } from "../shared.js";
import { sendAudio, type Transcribe } from "./api.js";

/**
 * The mic by Home's add box and Shopping's Add (#78). Tap to record, tap to
 * stop (or it stops at 30 seconds), and the clip goes to
 * POST /board/api/transcribe. What was heard comes back in an editable box
 * ("Heard: …") with Add and Cancel; Add goes through the same add as typing.
 * The words are only ever data for that add.
 *
 * Anything that goes wrong (no mic, permission refused, nothing heard, the
 * service down) puts a plain message up and the cursor in the typed box, so
 * nothing is lost. The microphone is let go as soon as recording stops, is
 * cancelled, or the island goes away.
 *
 * While recording, sending or showing "Heard: …", the panel has the class
 * .micbox, so the page's minute reload and refreshSoon wait (see main.tsx
 * and refresh.ts).
 */

/** A recording in progress. */
export interface Recording {
  /** Stops, lets the mic go, and gives the clip. */
  stop(): Promise<Blob>;
  /** Stops and lets the mic go, throwing the clip away. */
  cancel(): void;
}
/** Opens the mic and starts recording. Rejects if there's no mic or no permission. */
export type StartRecording = () => Promise<Recording>;

/** The types to ask MediaRecorder for, best first. The server takes WebM only. */
export const MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm"];

/** Whether this browser can record at all (Chrome 138 can, over HTTPS). */
export function canRecord(): boolean {
  return (
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === "function" &&
    typeof MediaRecorder !== "undefined"
  );
}

/** getUserMedia and MediaRecorder, as the board uses them. */
export const startRecording: StartRecording = async () => {
  const mime = MIME_TYPES.find((t) => MediaRecorder.isTypeSupported(t));
  if (!mime) throw new Error("No WebM recording here");
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const release = () => stream.getTracks().forEach((t) => t.stop());
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, { mimeType: mime });
  } catch (err) {
    release();
    throw err;
  }
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };
  recorder.start();
  return {
    stop: () =>
      new Promise<Blob>((resolve) => {
        recorder.onstop = () => {
          release();
          resolve(new Blob(chunks, { type: mime }));
        };
        if (recorder.state === "inactive") recorder.onstop(new Event("stop"));
        else recorder.stop();
      }),
    cancel: () => {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      if (recorder.state !== "inactive") recorder.stop();
      release();
    },
  };
};

export const MIC_MESSAGES = {
  noMic: "The microphone isn't working. Type it instead.",
  nothing: "Didn't catch that. Try again, or type it.",
  tooLong: "That was too long to send. Type it instead.",
  tooMany: "That's a lot of tries for now. Type it instead.",
  failed: "Couldn't work out what was said. Type it instead.",
};

function messageFor(status: number): string {
  if (status === 413) return MIC_MESSAGES.tooLong;
  if (status === 429) return MIC_MESSAGES.tooMany;
  return MIC_MESSAGES.failed;
}

type Stage = "idle" | "opening" | "recording" | "sending" | "heard";

export interface MicOptions {
  csrf: string;
  /** The typed box, for when the mic can't help. */
  typed: () => HTMLElement | null;
  /**
   * Dictating into a box (#109): the words go straight to this instead of
   * showing "Heard: …" with Add, and the person presses the box's own button.
   */
  onHeard?: (words: string) => void;
  start?: StartRecording;
  transcribe?: Transcribe;
}

export function useMic(options: MicOptions) {
  const start = options.start || startRecording;
  const transcribe = options.transcribe || sendAudio;
  const [stage, setStage] = useState<Stage>("idle");
  const [seconds, setSeconds] = useState(0);
  const [heard, setHeard] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const recording = useRef<Recording | null>(null);
  const ticker = useRef<number | null>(null);
  const alive = useRef(true);

  const stopTicking = () => {
    if (ticker.current !== null) clearInterval(ticker.current);
    ticker.current = null;
  };
  useEffect(
    () => () => {
      alive.current = false;
      stopTicking();
      if (recording.current) recording.current.cancel();
      recording.current = null;
    },
    [],
  );

  /** Back to the typed box, with a message. */
  const fallBack = (text: string) => {
    if (!alive.current) return;
    setStage("idle");
    setMessage(text);
    const box = options.typed();
    if (box) box.focus();
  };

  const stop = () => {
    const rec = recording.current;
    if (!rec) return;
    recording.current = null;
    stopTicking();
    setStage("sending");
    rec.stop().then(
      (clip) =>
        transcribe(clip, options.csrf, (answer) => {
          if (!alive.current) return;
          if (!answer.ok) return fallBack(messageFor(answer.status));
          const words = answer.text.replace(/\s+/g, " ").trim().slice(0, ADD_TEXT_MAX);
          if (!words) return fallBack(MIC_MESSAGES.nothing);
          if (options.onHeard) {
            setStage("idle");
            options.onHeard(words);
            const box = options.typed();
            if (box) box.focus();
            return;
          }
          setHeard(words);
          setStage("heard");
        }),
      () => fallBack(MIC_MESSAGES.noMic),
    );
  };

  const begin = () => {
    if (stage !== "idle") return;
    setMessage(null);
    setStage("opening");
    start().then(
      (rec) => {
        if (!alive.current) return rec.cancel();
        recording.current = rec;
        const started = Date.now();
        setSeconds(0);
        setStage("recording");
        ticker.current = window.setInterval(() => {
          const s = Math.min(MIC_MAX_SECONDS, Math.floor((Date.now() - started) / 1000));
          setSeconds(s);
          if (s >= MIC_MAX_SECONDS) stop();
        }, 250);
      },
      () => fallBack(MIC_MESSAGES.noMic),
    );
  };

  /** Closes "Heard: …" without adding anything. */
  const cancel = () => {
    setHeard("");
    setStage("idle");
  };

  return { stage, seconds, heard, setHeard, message, begin, stop, cancel };
}

export type Mic = ReturnType<typeof useMic>;

const clock = (s: number) => Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");

/** The button that sits by Add: Speak, then Stop while recording. */
export function MicButton(props: { mic: Mic }) {
  const { mic } = props;
  const recording = mic.stage === "recording";
  return (
    <button
      type="button"
      class={recording ? "btn mic on" : "btn mic"}
      aria-pressed={recording}
      disabled={mic.stage === "opening" || mic.stage === "sending" || mic.stage === "heard"}
      onClick={() => (recording ? mic.stop() : mic.begin())}
    >
      {recording ? "Stop" : "Speak"}
    </button>
  );
}

/** Puts heard words after what's already typed, within `max` characters. */
export function addWords(typed: string, words: string, max: number): string {
  const before = typed.replace(/\s+$/, "");
  return (before ? before + " " + words : words).slice(0, max);
}

/**
 * The timer while recording, "Listening…" while it's sent, then "Heard: …"
 * with Add and Cancel. `add` is the same add as the typed box; `done(true)`
 * closes the panel, `done(false)` keeps the words for another go.
 */
export function MicPanel(props: { mic: Mic; busy?: boolean; add?: (text: string, done: (ok: boolean) => void) => void }) {
  const { mic } = props;
  const words = mic.heard.replace(/\s+/g, " ").trim();
  const onAdd = () => {
    if (!props.add || !words || words.length > ADD_TEXT_MAX || props.busy) return;
    props.add(words, (ok) => {
      if (ok) mic.cancel();
    });
  };

  if (mic.stage === "recording") {
    return (
      <p class="micbox" role="status">
        <span class="micdot" aria-hidden="true" /> Recording {clock(mic.seconds)} of {clock(MIC_MAX_SECONDS)}. Tap Stop when you've finished.
      </p>
    );
  }
  if (mic.stage === "sending" || mic.stage === "opening") {
    return (
      <p class="micbox" role="status">
        {mic.stage === "opening" ? "Opening the microphone…" : "Working out what was said…"}
      </p>
    );
  }
  if (mic.stage === "heard") {
    return (
      <div class="micbox heard">
        <label for="fb-heard" class="addlabel">
          Heard:
        </label>
        <input
          id="fb-heard"
          type="text"
          maxLength={ADD_TEXT_MAX}
          autocomplete="off"
          value={mic.heard}
          onInput={(e) => mic.setHeard((e.currentTarget as HTMLInputElement).value)}
          onKeyDown={(e) => {
            // Enter adds these words, not the typed box's form around them.
            if (e.key === "Enter") {
              e.preventDefault();
              onAdd();
            }
          }}
        />
        <button type="button" class="btn primary" disabled={props.busy || !words} onClick={onAdd}>
          {props.busy ? "Adding…" : "Add"}
        </button>
        <button type="button" class="btn" disabled={props.busy} onClick={mic.cancel}>
          Cancel
        </button>
      </div>
    );
  }
  return mic.message ? (
    <p class="rmsg addmsg micmsg" role="status">
      {mic.message}
    </p>
  ) : null;
}
