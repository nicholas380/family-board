import { SAY, type LaterAnswer } from "../capture/later.js";
import type { CaptureInput, CaptureOutcome } from "../capture/service.js";
import type { AlexaRequest } from "./verify.js";

/**
 * What the skill says. Only called with a request that has passed
 * AlexaVerifier. Returns null for requests that need no reply
 * (SessionEndedRequest, and request types we don't handle).
 */

export const SPEECH = {
  launch: "What do you need?",
  anythingElse: "Anything else?",
  goOn: "Go on.",
  bye: "OK.",
  help: "Tell me what to add, for example: add swimming kit on Thursday.",
  fallback: "Sorry, I didn't catch that. Try 'add swimming kit on Thursday'.",
} as const;

export interface AlexaResponse {
  version: "1.0";
  /** Kept by Alexa for the session's next turn. */
  sessionAttributes?: Record<string, string>;
  response: {
    outputSpeech: { type: "PlainText"; text: string };
    reprompt?: { outputSpeech: { type: "PlainText"; text: string } };
    shouldEndSession: boolean;
  };
}

type Capture = (input: CaptureInput) => Promise<CaptureOutcome>;

/** A capture finishing in the background (#143): "yes" waits for it, "no" takes it off. */
export interface AlexaLater {
  waitFor(id: string, until: number): Promise<LaterAnswer>;
  cancel(id: string): Promise<void>;
}

/** How long "yes" waits for the background capture. Alexa allows 8 s in all. */
export const YES_WAIT_MS = 6000;
const LATER_KEY = "laterCapture";
const LATER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Intents whose carrier word is part of the request. Alexa leaves the
 * carrier out of the slot ("book the vet" arrives as "the vet"), so it's put
 * back. CaptureIntent's carriers ("add", "remind us") carry no meaning of
 * their own, so nothing is added for it.
 */
export const CARRIER_VERBS: Record<string, string> = {
  CaptureIntent: "",
  BuyIntent: "buy",
  BookIntent: "book",
  SortOutIntent: "sort out",
};

const END_INTENTS = new Set([
  "AMAZON.NoIntent",
  "AMAZON.StopIntent",
  "AMAZON.CancelIntent",
  "AMAZON.NavigateHomeIntent",
]);

export async function handleAlexa(request: AlexaRequest, capture: Capture, later?: AlexaLater): Promise<AlexaResponse | null> {
  const r = request.request;
  const started = Date.now();
  if (r.type === "LaunchRequest") return ask(SPEECH.launch, SPEECH.launch);
  if (r.type !== "IntentRequest" || !r.intent) return null;

  const intent = r.intent.name;
  const verb = CARRIER_VERBS[intent];
  if (verb !== undefined) {
    const words = r.intent.slots?.request?.value?.trim();
    if (!words) return ask(SPEECH.fallback, SPEECH.launch);
    const text = verb ? `${verb} ${words}` : words;
    const { summary, heardTooLittle, handedOff } = await capture({ text: text.slice(0, 1000), from: "Alexa", source: "alexa" });
    if (heardTooLittle) return ask(`${summary} ${SPEECH.launch}`, SPEECH.launch);
    // Finishing in the background: ask, keeping the capture's ID for the answer. The reprompt is needed:
    // without one, Alexa says "There was a problem with the requested skill's response" if nobody answers.
    if (handedOff) return listen(summary, SAY.reprompt, { [LATER_KEY]: handedOff.id });
    return ask(`${summary} ${SPEECH.anythingElse}`, SPEECH.anythingElse);
  }

  const pending = laterId(request);
  if (pending && later && intent === "AMAZON.YesIntent") {
    const answer = await later.waitFor(pending, started + YES_WAIT_MS);
    const line =
      answer.kind === "done" ? answer.summary || SAY.stillGoing
      : answer.kind === "failed" ? SAY.couldNot
      : answer.kind === "gone" ? SPEECH.bye
      : SAY.stillGoing;
    return ask(`${line} ${SPEECH.anythingElse}`, SPEECH.anythingElse);
  }
  if (pending && later && (intent === "AMAZON.NoIntent" || intent === "AMAZON.CancelIntent")) {
    await later.cancel(pending);
    return say(SAY.leftOff);
  }
  if (intent === "AMAZON.YesIntent") return ask(SPEECH.goOn, SPEECH.launch);
  if (END_INTENTS.has(intent)) return say(SPEECH.bye);
  if (intent === "AMAZON.HelpIntent") return ask(SPEECH.help, SPEECH.launch);
  return ask(SPEECH.fallback, SPEECH.launch);
}

/** The background capture this session is waiting on, if any. */
function laterId(request: AlexaRequest): string | null {
  const value = request.session?.attributes?.[LATER_KEY];
  return typeof value === "string" && LATER_ID.test(value) ? value : null;
}

/** Speak and listen for an answer, keeping `attributes` for it. */
function listen(text: string, reprompt: string, attributes: Record<string, string>): AlexaResponse {
  return { ...ask(text, reprompt), sessionAttributes: attributes };
}

/**
 * Speak and keep the session open for an answer. It clears the session's
 * attributes: Alexa keeps them for the whole session unless the skill
 * replaces them, so a background capture's ID left there would turn a
 * later "no" (to "Anything else?") into "take it all off" (seen 26 Nov).
 * Only `listen` sets one, so only the answer straight after the question
 * can act on it.
 */
function ask(text: string, reprompt: string): AlexaResponse {
  return {
    version: "1.0",
    sessionAttributes: {},
    response: {
      outputSpeech: { type: "PlainText", text },
      reprompt: { outputSpeech: { type: "PlainText", text: reprompt } },
      shouldEndSession: false,
    },
  };
}

/** Speak and end the session. */
function say(text: string): AlexaResponse {
  return { version: "1.0", response: { outputSpeech: { type: "PlainText", text }, shouldEndSession: true } };
}
