import { sign } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { readFileSync } from "node:fs";
import { CARRIER_VERBS, SPEECH, type AlexaLater } from "../src/alexa/handler.js";
import { SAY, type LaterAnswer } from "../src/capture/later.js";
import { AlexaVerifier, normaliseCertUrl } from "../src/alexa/verify.js";
import type { CaptureInput, CaptureOutcome } from "../src/capture/service.js";
import { memoryLogger } from "../src/log.js";
import { makeTestPki, type TestPki } from "./alexaCerts.js";

const SKILL_ID = "amzn1.ask.skill.test-family-board";
const CERT_URL = "https://s3.amazonaws.com/echo.api/echo-api-cert-12.pem";
/**
 * The tests' clock. The test certificates are made "valid from now" (to the
 * second) when the tests start, so the clock is set after they're made, with
 * a margin. A fixed date here would fail whenever the tests ran after it.
 */
let NOW: Date;

let pki: TestPki;
beforeAll(() => {
  pki = makeTestPki();
  NOW = new Date(Date.now() + 2_000);
});

function alexaBody(
  request: Record<string, unknown>,
  options: { skillId?: string; timestamp?: Date; attributes?: Record<string, unknown> } = {},
) {
  const applicationId = options.skillId ?? SKILL_ID;
  return JSON.stringify({
    version: "1.0",
    session: {
      new: false,
      sessionId: "s1",
      application: { applicationId },
      user: { userId: "u1" },
      ...(options.attributes ? { attributes: options.attributes } : {}),
    },
    context: { System: { application: { applicationId }, user: { userId: "u1" } } },
    request: {
      requestId: "r1",
      timestamp: (options.timestamp ?? NOW).toISOString(),
      locale: "en-GB",
      ...request,
    },
  });
}

const intent = (name: string, slots?: Record<string, { name: string; value?: string }>, attributes?: Record<string, unknown>) =>
  alexaBody({ type: "IntentRequest", intent: { name, confirmationStatus: "NONE", ...(slots ? { slots } : {}) } }, { attributes });

function setup(
  options: {
    now?: Date;
    chains?: Record<string, string>;
    trustRoot?: boolean;
    capture?: (input: CaptureInput) => Promise<CaptureOutcome>;
    later?: AlexaLater;
  } = {},
) {
  const captured: CaptureInput[] = [];
  const fetched: string[] = [];
  const log = memoryLogger();
  const chains = options.chains ?? { [CERT_URL]: pki.chainPem };
  const verifier = new AlexaVerifier({
    skillId: SKILL_ID,
    trustedRoots: options.trustRoot === false ? [] : [pki.root],
    now: () => options.now ?? NOW,
    fetchCertChain: async (url) => {
      fetched.push(url);
      const pem = chains[url];
      if (!pem) throw new Error("404");
      return pem;
    },
    log,
  });
  const app = createApp({
    alexa: {
      verifier,
      capture: async (input) => {
        captured.push(input);
        if (options.capture) return options.capture(input);
        if (input.text === "add") return { summary: "I only heard 'add'. Please say it all again.", heardTooLittle: true };
        return { summary: "Added milk to Shopping." };
      },
      later: options.later,
      log,
    },
  });

  const post = (
    body: string,
    headers: { key?: string; certUrl?: string | null; signature?: string | null; signedBody?: string } = {},
  ) => {
    const signature =
      headers.signature === undefined
        ? sign("sha256", Buffer.from(headers.signedBody ?? body), headers.key ?? pki.leafKey).toString("base64")
        : headers.signature;
    const certUrl = headers.certUrl === undefined ? CERT_URL : headers.certUrl;
    return app.request("/alexa", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(certUrl === null ? {} : { SignatureCertChainUrl: certUrl }),
        ...(signature === null ? {} : { "Signature-256": signature }),
      },
      body,
    });
  };

  const rejectedWith = () => log.lines.filter((l) => l.message === "alexa.rejected").map((l) => l.fields?.reason);
  return { post, captured, fetched, log, rejectedWith };
}

describe("Alexa request verification", () => {
  it("accepts a correctly signed, fresh request for our skill", async () => {
    const { post } = setup();
    const res = await post(alexaBody({ type: "LaunchRequest" }));
    expect(res.status).toBe(200);
  });

  it("rejects a body that doesn't match its signature", async () => {
    const { post, captured, rejectedWith } = setup();
    const body = intent("CaptureIntent", { request: { name: "request", value: "milk" } });
    const res = await post(body, { signedBody: body.replace("milk", "everything") });
    expect(res.status).toBe(400);
    expect(rejectedWith()).toEqual(["bad-signature"]);
    expect(captured).toHaveLength(0);
  });

  it("rejects a signature made with someone else's key", async () => {
    const { post, rejectedWith } = setup();
    const res = await post(alexaBody({ type: "LaunchRequest" }), { key: pki.untrustedKey });
    expect(res.status).toBe(400);
    expect(rejectedWith()).toEqual(["bad-signature"]);
  });

  it("rejects missing headers", async () => {
    const { post, rejectedWith } = setup();
    expect((await post(alexaBody({ type: "LaunchRequest" }), { signature: null })).status).toBe(400);
    expect((await post(alexaBody({ type: "LaunchRequest" }), { certUrl: null })).status).toBe(400);
    expect(rejectedWith()).toEqual(["missing-signature", "bad-cert-url"]);
  });

  it.each([
    ["http", "http://s3.amazonaws.com/echo.api/echo-api-cert.pem"],
    ["another host", "https://notamazon.com/echo.api/echo-api-cert.pem"],
    ["the wrong path case", "https://s3.amazonaws.com/EcHo.aPi/echo-api-cert.pem"],
    ["another path", "https://s3.amazonaws.com/invalid.path/echo-api-cert.pem"],
    ["another port", "https://s3.amazonaws.com:563/echo.api/echo-api-cert.pem"],
    ["a path that climbs out", "https://s3.amazonaws.com/echo.api/../invalid.path/cert.pem"],
  ])("rejects a certificate URL with %s, without downloading it", async (_name, url) => {
    const { post, fetched, rejectedWith } = setup();
    const res = await post(alexaBody({ type: "LaunchRequest" }), { certUrl: url });
    expect(res.status).toBe(400);
    expect(rejectedWith()).toEqual(["bad-cert-url"]);
    expect(fetched).toHaveLength(0);
  });

  it("rejects a stale timestamp (more than 150 seconds old)", async () => {
    const { post, rejectedWith } = setup();
    const body = alexaBody({ type: "LaunchRequest" }, { timestamp: new Date(NOW.getTime() - 151_000) });
    expect((await post(body)).status).toBe(400);
    expect(rejectedWith()).toEqual(["stale-timestamp"]);
  });

  it("rejects a timestamp too far in the future, and accepts one just inside the window", async () => {
    const { post } = setup();
    const future = alexaBody({ type: "LaunchRequest" }, { timestamp: new Date(NOW.getTime() + 151_000) });
    expect((await post(future)).status).toBe(400);
    const recent = alexaBody({ type: "LaunchRequest" }, { timestamp: new Date(NOW.getTime() - 149_000) });
    expect((await post(recent)).status).toBe(200);
  });

  it("rejects a request for another skill", async () => {
    const { post, rejectedWith } = setup();
    const body = alexaBody({ type: "LaunchRequest" }, { skillId: "amzn1.ask.skill.someone-else" });
    expect((await post(body)).status).toBe(400);
    expect(rejectedWith()).toEqual(["wrong-skill"]);
  });

  it("rejects an expired certificate", async () => {
    const later = new Date(NOW.getTime() + 11 * 365 * 86_400_000);
    const { post, rejectedWith } = setup({ now: later });
    const body = alexaBody({ type: "LaunchRequest" }, { timestamp: later });
    expect((await post(body)).status).toBe(400);
    expect(rejectedWith()).toEqual(["cert-expired"]);
  });

  it("rejects a certificate that isn't for echo-api.amazon.com", async () => {
    const { post, rejectedWith } = setup({ chains: { [CERT_URL]: pki.wrongDomainChainPem } });
    expect((await post(alexaBody({ type: "LaunchRequest" }), { key: pki.wrongDomainKey })).status).toBe(400);
    expect(rejectedWith()).toEqual(["cert-wrong-domain"]);
  });

  it("rejects a certificate that doesn't chain to a trusted root", async () => {
    const { post, rejectedWith } = setup({ chains: { [CERT_URL]: pki.untrustedChainPem } });
    expect((await post(alexaBody({ type: "LaunchRequest" }), { key: pki.untrustedKey })).status).toBe(400);
    expect(rejectedWith()).toEqual(["cert-untrusted"]);
  });

  it("rejects a chain when no root is trusted", async () => {
    const { post, rejectedWith } = setup({ trustRoot: false });
    expect((await post(alexaBody({ type: "LaunchRequest" }))).status).toBe(400);
    expect(rejectedWith()).toEqual(["cert-untrusted"]);
  });

  it("downloads each certificate chain once", async () => {
    const { post, fetched } = setup();
    await post(alexaBody({ type: "LaunchRequest" }));
    await post(alexaBody({ type: "LaunchRequest" }));
    expect(fetched).toEqual([CERT_URL]);
  });

  it("logs the reason, never the body", async () => {
    const { post, log } = setup();
    const body = intent("CaptureIntent", { request: { name: "request", value: "secret birthday present" } });
    await post(body, { signedBody: "{}" });
    expect(JSON.stringify(log.lines)).not.toContain("secret birthday present");
  });
});

describe("certificate URL rules", () => {
  it.each([
    ["https://s3.amazonaws.com/echo.api/echo-api-cert.pem", "https://s3.amazonaws.com/echo.api/echo-api-cert.pem"],
    ["https://s3.amazonaws.com:443/echo.api/echo-api-cert.pem", "https://s3.amazonaws.com/echo.api/echo-api-cert.pem"],
    ["https://s3.amazonaws.com/echo.api/../echo.api/echo-api-cert.pem", "https://s3.amazonaws.com/echo.api/echo-api-cert.pem"],
    ["HTTPS://S3.AMAZONAWS.COM/echo.api/echo-api-cert.pem", "https://s3.amazonaws.com/echo.api/echo-api-cert.pem"],
    ["https://s3.amazonaws.com//echo.api//echo-api-cert.pem#x", "https://s3.amazonaws.com/echo.api/echo-api-cert.pem"],
  ])("accepts %s", (raw, normalised) => {
    expect(normaliseCertUrl(raw)).toBe(normalised);
  });

  it.each([
    "http://s3.amazonaws.com/echo.api/echo-api-cert.pem",
    "https://notamazon.com/echo.api/echo-api-cert.pem",
    "https://s3.amazonaws.com/EcHo.aPi/echo-api-cert.pem",
    "https://s3.amazonaws.com/invalid.path/echo-api-cert.pem",
    "https://s3.amazonaws.com:563/echo.api/echo-api-cert.pem",
    "https://user@s3.amazonaws.com/echo.api/echo-api-cert.pem",
    "https://s3.amazonaws.com.evil.example/echo.api/echo-api-cert.pem",
    "https://s3.amazonaws.com/echo.api",
    "not a url",
  ])("rejects %s", (raw) => {
    expect(normaliseCertUrl(raw)).toBeNull();
  });
});

describe("Alexa intents", () => {
  it("LaunchRequest asks what you need", async () => {
    const { post } = setup();
    expect(await (await post(alexaBody({ type: "LaunchRequest" }))).json()).toEqual({
      version: "1.0",
      sessionAttributes: {},
      response: {
        outputSpeech: { type: "PlainText", text: "What do you need?" },
        reprompt: { outputSpeech: { type: "PlainText", text: "What do you need?" } },
        shouldEndSession: false,
      },
    });
  });

  it("CaptureIntent captures as Alexa, says the summary, asks for more and stays open", async () => {
    const { post, captured } = setup();
    const res = await post(intent("CaptureIntent", { request: { name: "request", value: "milk and bread" } }));
    expect(captured).toEqual([{ text: "milk and bread", from: "Alexa", source: "alexa" }]);
    expect(await res.json()).toEqual({
      version: "1.0",
      sessionAttributes: {},
      response: {
        outputSpeech: { type: "PlainText", text: "Added milk to Shopping. Anything else?" },
        reprompt: { outputSpeech: { type: "PlainText", text: "Anything else?" } },
        shouldEndSession: false,
      },
    });
  });

  it("CaptureIntent with nothing heard says the fallback line and captures nothing", async () => {
    const { post, captured } = setup();
    const res = await post(intent("CaptureIntent", { request: { name: "request" } }));
    expect(captured).toHaveLength(0);
    expect((await res.json()).response.outputSpeech.text).toBe(SPEECH.fallback);
  });

  it.each([
    ["AMAZON.YesIntent", "Go on.", false],
    ["AMAZON.NoIntent", "OK.", true],
    ["AMAZON.StopIntent", "OK.", true],
    ["AMAZON.CancelIntent", "OK.", true],
    ["AMAZON.HelpIntent", SPEECH.help, false],
    ["AMAZON.FallbackIntent", "Sorry, I didn't catch that. Try 'add swimming kit on Thursday'.", false],
  ])("%s says %j (ends session: %s)", async (name, text, ends) => {
    const { post, captured } = setup();
    const json = await (await post(intent(name))).json();
    expect(json.version).toBe("1.0");
    expect(json.response.outputSpeech).toEqual({ type: "PlainText", text });
    expect(json.response.shouldEndSession).toBe(ends);
    if (ends) expect(json.response.reprompt).toBeUndefined();
    else expect(json.response.reprompt.outputSpeech.type).toBe("PlainText");
    expect(captured).toHaveLength(0);
  });

  it("HelpIntent gives a one-line example", () => {
    expect(SPEECH.help).toMatch(/^[^\n]+$/);
    expect(SPEECH.help).toContain("for example");
  });

  it("SessionEndedRequest gets an empty 200", async () => {
    const { post } = setup();
    const res = await post(alexaBody({ type: "SessionEndedRequest", reason: "USER_INITIATED" }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("");
  });

  it.each([
    ["BuyIntent", "steaks", "buy steaks"],
    ["BookIntent", "the vet", "book the vet"],
    ["SortOutIntent", "Jo's party", "sort out Jo's party"],
  ])("%s puts its carrier word back: %j is captured as %j", async (name, heard, text) => {
    const { post, captured } = setup();
    const res = await post(intent(name, { request: { name: "request", value: heard } }));
    expect(captured).toEqual([{ text, from: "Alexa", source: "alexa" }]);
    expect((await res.json()).response.shouldEndSession).toBe(false);
  });

  it("when too little was heard, asks what you need again instead of 'Anything else?'", async () => {
    const { post } = setup();
    const json = await (await post(intent("CaptureIntent", { request: { name: "request", value: "add" } }))).json();
    expect(json.response.outputSpeech.text).toBe("I only heard 'add'. Please say it all again. What do you need?");
    expect(json.response.reprompt.outputSpeech.text).toBe(SPEECH.launch);
    expect(json.response.shouldEndSession).toBe(false);
  });

  it("logs why a session ended, and not what was said", async () => {
    const { post, log } = setup();
    await post(
      alexaBody({
        type: "SessionEndedRequest",
        reason: "ERROR",
        error: { type: "INVALID_RESPONSE", message: "book the vet" },
      }),
    );
    const line = log.lines.find((l) => l.message === "alexa.session_ended");
    expect(line?.fields).toEqual({ reason: "ERROR", errorType: "INVALID_RESPONSE" });
    expect(JSON.stringify(log.lines)).not.toContain("book the vet");
  });

  it("logs how long verifying took", async () => {
    const { post, log } = setup();
    await post(alexaBody({ type: "LaunchRequest" }));
    const line = log.lines.find((l) => l.message === "alexa.handled");
    expect(line?.fields).toMatchObject({ type: "LaunchRequest", verifyMs: expect.any(Number), uptimeS: expect.any(Number) });
  });
});

describe("Alexa: a capture finishing in the background (#143)", () => {
  const ID = "0f8c2a4e-1b2c-4d5e-8f90-123456789abc";
  function laterFake(answer: LaterAnswer) {
    const calls: string[] = [];
    const later: AlexaLater = {
      waitFor: async (id) => (calls.push(`wait ${id}`), answer),
      cancel: async (id) => void calls.push(`cancel ${id}`),
    };
    return { later, calls };
  }
  const handedOff = async (): Promise<CaptureOutcome> => ({
    summary: "I'll add swimming on Saturday to the calendar, OK?",
    handedOff: { id: ID },
    saved: [],
  });

  it("asks the question, keeps the capture's ID for the answer, and reprompts if nobody answers", async () => {
    const { post } = setup({ capture: handedOff, later: laterFake({ kind: "still-going" }).later });
    const res = await post(intent("CaptureIntent", { request: { name: "request", value: "swimming on Saturday at 10" } }));
    expect(await res.json()).toEqual({
      version: "1.0",
      sessionAttributes: { laterCapture: ID },
      response: {
        outputSpeech: { type: "PlainText", text: "I'll add swimming on Saturday to the calendar, OK?" },
        reprompt: { outputSpeech: { type: "PlainText", text: SAY.reprompt } },
        shouldEndSession: false,
      },
    });
  });

  it("'yes' waits for it and reads back what was saved", async () => {
    const { later, calls } = laterFake({ kind: "done", summary: "Added Swimming to the calendar for Saturday." });
    const { post } = setup({ later });
    const body = await (await post(intent("AMAZON.YesIntent", undefined, { laterCapture: ID }))).json();
    expect(calls).toEqual([`wait ${ID}`]);
    expect(body.response.outputSpeech.text).toBe("Added Swimming to the calendar for Saturday. Anything else?");
    expect(body.response.shouldEndSession).toBe(false);
    // Cleared, so a later "no" (to "Anything else?") can't take it all off (seen 26 Nov).
    expect(body.sessionAttributes).toEqual({});
  });

  it.each([
    [{ kind: "still-going" } as LaterAnswer, `${SAY.stillGoing} Anything else?`],
    [{ kind: "failed" } as LaterAnswer, `${SAY.couldNot} Anything else?`],
  ])("'yes' when it isn't done: %o", async (answer, line) => {
    const { post } = setup({ later: laterFake(answer).later });
    const body = await (await post(intent("AMAZON.YesIntent", undefined, { laterCapture: ID }))).json();
    expect(body.response.outputSpeech.text).toBe(line);
  });

  it.each(["AMAZON.NoIntent", "AMAZON.CancelIntent"])("%s takes it all off and ends", async (name) => {
    const { later, calls } = laterFake({ kind: "still-going" });
    const { post } = setup({ later });
    const body = await (await post(intent(name, undefined, { laterCapture: ID }))).json();
    expect(calls).toEqual([`cancel ${ID}`]);
    expect(body.response).toEqual({ outputSpeech: { type: "PlainText", text: SAY.leftOff }, shouldEndSession: true });
  });

  it("'yes' and 'no' with no capture waiting (or a made-up ID) mean what they always have", async () => {
    const { later, calls } = laterFake({ kind: "done", summary: "x" });
    const { post } = setup({ later });
    expect((await (await post(intent("AMAZON.YesIntent"))).json()).response.outputSpeech.text).toBe(SPEECH.goOn);
    expect((await (await post(intent("AMAZON.YesIntent", undefined, { laterCapture: "../etc" }))).json()).response.outputSpeech.text).toBe(SPEECH.goOn);
    expect((await (await post(intent("AMAZON.NoIntent", undefined, { laterCapture: 5 }))).json()).response.outputSpeech.text).toBe(SPEECH.bye);
    expect(calls).toEqual([]);
  });
});

describe("Alexa: the background capture's ID lasts one answer (#143)", () => {
  const ID = "0f8c2a4e-1b2c-4d5e-8f90-123456789abc";
  it("a reply to anything but the question clears it, so the next 'no' just ends", async () => {
    const calls: string[] = [];
    const later: AlexaLater = {
      waitFor: async () => ({ kind: "done", summary: "Added Swimming to the calendar for Sunday." }),
      cancel: async (id) => void calls.push(`cancel ${id}`),
    };
    const { post } = setup({ later, capture: async () => ({ summary: "Added milk to Shopping." }) });
    for (const body of [
      intent("AMAZON.YesIntent", undefined, { laterCapture: ID }),
      intent("CaptureIntent", { request: { name: "request", value: "milk" } }, { laterCapture: ID }),
      intent("AMAZON.HelpIntent", undefined, { laterCapture: ID }),
      intent("AMAZON.FallbackIntent", undefined, { laterCapture: ID }),
    ]) {
      expect((await (await post(body)).json()).sessionAttributes).toEqual({});
    }
    expect(calls).toEqual([]);
  });
});

describe("interaction model", () => {
  const model = JSON.parse(readFileSync(new URL("../alexa/interaction-model.json", import.meta.url), "utf8"));
  const intents: { name: string; samples: string[] }[] = model.interactionModel.languageModel.intents;

  it("every custom intent is one the handler captures with", () => {
    const custom = intents.filter((i) => !i.name.startsWith("AMAZON.")).map((i) => i.name);
    expect(custom.sort()).toEqual(Object.keys(CARRIER_VERBS).sort());
  });

  it("no sample is in two intents", () => {
    const all = intents.flatMap((i) => i.samples.map((s) => s.toLowerCase()));
    expect(new Set(all).size).toBe(all.length);
  });
});
