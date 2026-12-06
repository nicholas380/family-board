import { describe, expect, it } from "vitest";
import { GcsProcessedStore, prune, STATE_OBJECT } from "../src/integrations/gcsState.js";
import {
  bodyText,
  DelegatedGmailToken,
  GMAIL_READONLY_SCOPE,
  GoogleGmailReader,
  htmlToText,
  parseAddress,
} from "../src/integrations/gmail.js";
import { memoryLogger } from "../src/log.js";

interface Call {
  method: string;
  url: string;
  body?: string;
  headers: Headers;
}

function fakeFetch(answer: (call: Call) => Response | undefined) {
  const calls: Call[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { method: init?.method ?? "GET", url: String(input), body: init?.body as string | undefined, headers: new Headers(init?.headers) };
    calls.push(call);
    return answer(call) ?? new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fn, calls };
}
const json = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);
const b64 = (s: string) => Buffer.from(s).toString("base64url");

describe("Gmail reader", () => {
  const LABELS = ["Family Inbox", "Family Inbox/School - Oakfield"];

  function gmail(messages: Record<string, { labelIds: string[]; internalDate: string }>) {
    return fakeFetch((call) => {
      const url = new URL(call.url);
      if (url.pathname.endsWith("/labels")) {
        return json({
          labels: [
            { id: "INBOX", name: "INBOX" },
            { id: "Label_1", name: "Family Inbox" },
            { id: "Label_2", name: "Family Inbox/School - Oakfield" },
            { id: "Label_3", name: "Work" },
          ],
        });
      }
      if (url.pathname.endsWith("/messages")) {
        const label = url.searchParams.get("labelIds")!;
        return json({ messages: Object.entries(messages).filter(([, m]) => m.labelIds.includes(label)).map(([id]) => ({ id })) });
      }
      const id = /\/messages\/([^/?]+)$/.exec(url.pathname)?.[1];
      if (id && messages[id]) return json({ id, internalDate: messages[id].internalDate });
      return undefined;
    });
  }

  it("lists new mail in exactly the configured labels, from the last 7 days, oldest first", async () => {
    const { fn, calls } = gmail({
      a: { labelIds: ["Label_1"], internalDate: "1763900000000" },
      b: { labelIds: ["Label_2"], internalDate: "1763800000000" },
      c: { labelIds: ["Label_1", "Label_2"], internalDate: "1763850000000" },
      d: { labelIds: ["Label_3"], internalDate: "1763700000000" },
      done: { labelIds: ["Label_1"], internalDate: "1763600000000" },
    });
    const reader = new GoogleGmailReader({ labels: LABELS, getAccessToken: async () => "tok", fetch: fn, log: memoryLogger() });

    const found = await reader.listNew({ exclude: new Set(["done"]) });

    expect(found.map((m) => m.id)).toEqual(["b", "c", "a"]);
    const searches = calls.filter((c) => new URL(c.url).pathname.endsWith("/messages")).map((c) => new URL(c.url).searchParams);
    expect(searches.map((p) => p.get("labelIds"))).toEqual(["Label_1", "Label_2"]);
    expect(searches.every((p) => p.get("q") === "newer_than:7d")).toBe(true);
    expect(calls.every((c) => c.method === "GET")).toBe(true);
    expect(calls.every((c) => c.headers.get("Authorization") === "Bearer tok")).toBe(true);
  });

  it("searches a wider window only when asked, and never beyond 28 days", async () => {
    const { fn, calls } = gmail({ a: { labelIds: ["Label_1"], internalDate: "1763900000000" } });
    const reader = new GoogleGmailReader({ labels: LABELS, getAccessToken: async () => "tok", fetch: fn, log: memoryLogger() });

    await reader.listNew({ lookbackDays: 28 });
    const searches = calls.filter((c) => new URL(c.url).pathname.endsWith("/messages")).map((c) => new URL(c.url).searchParams);
    expect(searches.every((p) => p.get("q") === "newer_than:28d")).toBe(true);

    await expect(reader.listNew({ lookbackDays: 29 })).rejects.toThrow(RangeError);
    await expect(reader.listNew({ lookbackDays: 0 })).rejects.toThrow(RangeError);
  });

  it("names a configured label that doesn't exist", async () => {
    const { fn } = gmail({});
    const reader = new GoogleGmailReader({ labels: ["Family Inbox", "Typo"], getAccessToken: async () => "t", fetch: fn, log: memoryLogger() });
    await expect(reader.listNew()).rejects.toThrow("Gmail labels not found: Typo");
  });

  it("reads a message: headers, plain body, labels and attachments", async () => {
    const { fn } = fakeFetch((call) => {
      const path = new URL(call.url).pathname;
      if (path.endsWith("/labels")) return json({ labels: [{ id: "Label_2", name: "Family Inbox/School - Oakfield" }] });
      return json({
        id: "m1",
        internalDate: "1763800000000",
        labelIds: ["INBOX", "Label_2"],
        payload: {
          mimeType: "multipart/mixed",
          headers: [
            { name: "Subject", value: "Disco" },
            { name: "From", value: '"School Office" <Office@School.example>' },
            { name: "Date", value: "Fri, 20 Nov 2026 08:30:00 +0000" },
          ],
          parts: [
            { mimeType: "multipart/alternative", parts: [
              { mimeType: "text/plain", body: { data: b64("£3 entry") }, headers: [{ name: "Content-Type", value: "text/plain; charset=UTF-8" }] },
              { mimeType: "text/html", body: { data: b64("<p>ignored</p>") } },
            ] },
            { mimeType: "application/pdf", filename: "poster.pdf", body: { attachmentId: "att1", size: 1234 } },
          ],
        },
      });
    });
    const reader = new GoogleGmailReader({ labels: ["Family Inbox/School - Oakfield"], getAccessToken: async () => "t", fetch: fn, log: memoryLogger() });
    expect(await reader.getMessage("m1")).toEqual({
      id: "m1",
      subject: "Disco",
      fromAddress: "office@school.example",
      sentAt: new Date("2026-11-20T08:30:00Z"),
      labels: ["Family Inbox/School - Oakfield"],
      text: "£3 entry",
      attachments: [{ attachmentId: "att1", filename: "poster.pdf", mimeType: "application/pdf", size: 1234 }],
    });
  });

  it("falls back to the HTML body as text", () => {
    expect(
      bodyText({ mimeType: "text/html", body: { data: b64("<style>p{}</style><p>PE on <b>Thursday</b></p><p>Bring kit &amp; trainers</p>") } }),
    ).toBe("PE on Thursday\nBring kit & trainers");
  });

  it("converts HTML to readable text", () => {
    expect(htmlToText("<ul><li>One</li><li>Two</li></ul>Cost: &pound;3&nbsp;each<br>Thanks&#33;<script>evil()</script>")).toBe(
      "- One\n- Two\nCost: £3 each\nThanks!",
    );
  });

  it("parses sender addresses", () => {
    expect(parseAddress('"Mrs Smith" <Smith@School.Example>')).toBe("smith@school.example");
    expect(parseAddress("office@school.example")).toBe("office@school.example");
    expect(parseAddress("Undisclosed recipients")).toBe("");
  });
});

describe("delegated Gmail token", () => {
  it("signs a JWT for GMAIL_USER with only gmail.readonly, swaps it for a token, and caches it", async () => {
    let now = 1_763_900_000_000;
    const { fn, calls } = fakeFetch((call) => {
      if (call.url.includes(":signJwt")) return json({ keyId: "k", signedJwt: "signed.jwt.here" });
      if (call.url === "https://oauth2.googleapis.com/token") return json({ access_token: "gmail-token", expires_in: 3600 });
      return undefined;
    });
    const token = new DelegatedGmailToken({
      subject: "parent@family.example",
      getServiceAccountEmail: async () => "family-board-runner@proj.iam.gserviceaccount.com",
      getAdcToken: async () => "adc-token",
      fetch: fn,
      now: () => now,
    });

    expect(await token.getToken()).toBe("gmail-token");

    const signCall = calls[0]!;
    expect(signCall.url).toBe(
      "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/family-board-runner%40proj.iam.gserviceaccount.com:signJwt",
    );
    expect(signCall.headers.get("Authorization")).toBe("Bearer adc-token");
    const claims = JSON.parse(JSON.parse(signCall.body!).payload);
    expect(claims).toEqual({
      iss: "family-board-runner@proj.iam.gserviceaccount.com",
      sub: "parent@family.example",
      scope: GMAIL_READONLY_SCOPE,
      aud: "https://oauth2.googleapis.com/token",
      iat: 1_763_900_000,
      exp: 1_763_903_600,
    });
    expect(Object.fromEntries(new URLSearchParams(calls[1]!.body!))).toEqual({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: "signed.jwt.here",
    });

    now += 50 * 60_000;
    await token.getToken();
    expect(calls).toHaveLength(2); // cached

    now += 6 * 60_000; // within 5 minutes of expiry
    await token.getToken();
    expect(calls).toHaveLength(4);
  });
});

describe("delegated Gmail token failures", () => {
  const make = (respond: (url: string) => Response) =>
    new DelegatedGmailToken({
      subject: "parent@family.example",
      getServiceAccountEmail: async () => "family-board-runner@proj.iam.gserviceaccount.com",
      getAdcToken: async () => "adc-token",
      fetch: (async (url: string | URL | Request) => respond(String(url))) as typeof fetch,
    });

  it("says the token exchange failed and what Google said", async () => {
    const token = make((url) =>
      url.includes(":signJwt")
        ? json({ signedJwt: "s" })
        : json({ error: "unauthorized_client", error_description: "Client is unauthorized to retrieve access tokens using this method" }, { status: 401 }),
    );
    await expect(token.getToken()).rejects.toMatchObject({
      name: "GoogleAuthError",
      status: 401,
      stage: "token exchange",
      detail: "unauthorized_client: Client is unauthorized to retrieve access tokens using this method",
    });
  });

  it("says signJwt failed, reading Google's nested error", async () => {
    const token = make(() => json({ error: { code: 401, message: "Request had invalid credentials.", status: "UNAUTHENTICATED" } }, { status: 401 }));
    await expect(token.getToken()).rejects.toMatchObject({
      stage: "signJwt",
      detail: "UNAUTHENTICATED: Request had invalid credentials.",
    });
  });

  it("logs the failing step and Google's reason when the reader cannot get a token", async () => {
    const delegated = make((url) => (url.includes(":signJwt") ? json({ signedJwt: "s" }) : json({ error: "unauthorized_client" }, { status: 401 })));
    const log = memoryLogger();
    const reader = new GoogleGmailReader({ labels: ["Family Inbox"], getAccessToken: delegated.getToken, fetch: fakeFetch(() => undefined).fn, log });
    await expect(reader.getMessage("m1")).rejects.toThrow();
    expect(log.lines.find((l) => l.message === "gmail.request_failed")).toMatchObject({
      fields: { error: "GoogleAuthError (401)", stage: "token exchange", detail: "unauthorized_client" },
    });
  });

  describe("retries", () => {
    const tokenOk = () => json({ access_token: "gmail-token", expires_in: 3600 });
    /** Answers signJwt, then each token exchange with the next of `exchanges` (a thrown error or a response). */
    const sequence = (exchanges: (() => Response)[]) => {
      let exchange = 0;
      const urls: string[] = [];
      const waits: number[] = [];
      const log = memoryLogger();
      const token = new DelegatedGmailToken({
        subject: "parent@family.example",
        getServiceAccountEmail: async () => "family-board-runner@proj.iam.gserviceaccount.com",
        getAdcToken: async () => "adc-token",
        fetch: (async (url: string | URL | Request) => {
          urls.push(String(url));
          return String(url).includes(":signJwt") ? json({ signedJwt: "s" }) : exchanges[exchange++]!();
        }) as typeof fetch,
        log,
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      return { token, urls, waits, log };
    };
    const timeout = () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };

    it("tries once more after a 500 from Google, signing a fresh JWT, and says it recovered", async () => {
      const { token, urls, waits, log } = sequence([() => json({ error: "internal_failure" }, { status: 500 }), tokenOk]);
      await expect(token.getToken()).resolves.toBe("gmail-token");
      expect(urls.filter((u) => u.includes(":signJwt"))).toHaveLength(2);
      expect(waits).toEqual([2000]);
      expect(log.lines.find((l) => l.message === "gmail_token.request_retry")).toMatchObject({
        severity: "WARNING",
        fields: { error: "GoogleAuthError (500)", stage: "token exchange", detail: "internal_failure", attempt: 1 },
      });
      expect(log.lines.find((l) => l.message === "gmail_token.request_recovered")).toMatchObject({ fields: { attempts: 2 } });
      expect(log.lines.filter((l) => l.severity === "ERROR")).toEqual([]);
    });

    it("tries once more after a timeout", async () => {
      const { token } = sequence([timeout, tokenOk]);
      await expect(token.getToken()).resolves.toBe("gmail-token");
    });

    it("doesn't retry a 401: that is Google's real answer", async () => {
      const { token, urls, waits } = sequence([() => json({ error: "unauthorized_client" }, { status: 401 }), tokenOk]);
      await expect(token.getToken()).rejects.toMatchObject({ status: 401, stage: "token exchange" });
      expect(urls).toHaveLength(2);
      expect(waits).toEqual([]);
    });

    it("gives up after one retry, leaving the error log to the reader", async () => {
      const { token, waits, log } = sequence([
        () => json({ error: "internal_failure" }, { status: 500 }),
        () => json({ error: "internal_failure" }, { status: 503 }),
        tokenOk,
      ]);
      await expect(token.getToken()).rejects.toMatchObject({ status: 503, stage: "token exchange" });
      expect(waits).toEqual([2000]);
      expect(log.lines.filter((l) => l.severity === "ERROR")).toEqual([]);
    });
  });

  it("still fails with the status when the body is not JSON", async () => {
    const token = make(() => new Response("<html>nope</html>", { status: 401 }));
    const err = await token.getToken().catch((e: unknown) => e as Error & { detail?: string });
    expect(err).toMatchObject({ name: "GoogleAuthError", status: 401, stage: "signJwt" });
    expect((err as { detail?: string }).detail).toBeUndefined();
  });
});

describe("GCS processed store", () => {
  it("reads the state and its generation, or starts empty", async () => {
    const { fn, calls } = fakeFetch((call) =>
      call.url.includes("alt=media")
        ? json({ processed: { m1: "2026-11-20T10:00:00.000Z" } }, { headers: { "x-goog-generation": "42" } })
        : undefined,
    );
    const store = new GcsProcessedStore({ bucket: "fb-state", getAccessToken: async () => "t", fetch: fn });
    expect(await store.load()).toEqual({
      state: { processed: { m1: "2026-11-20T10:00:00.000Z" }, failures: {} },
      generation: "42",
    });
    expect(calls[0]!.url).toBe(`https://storage.googleapis.com/storage/v1/b/fb-state/o/${encodeURIComponent(STATE_OBJECT)}?alt=media`);

    const empty = new GcsProcessedStore({ bucket: "fb-state", getAccessToken: async () => "t", fetch: fakeFetch(() => undefined).fn });
    expect(await empty.load()).toEqual({ state: { processed: {}, failures: {} }, generation: "0" });
  });

  it("writes with ifGenerationMatch, dropping entries over 30 days old", async () => {
    const { fn, calls } = fakeFetch(() => json({ generation: "43" }));
    const store = new GcsProcessedStore({
      bucket: "fb-state",
      getAccessToken: async () => "t",
      fetch: fn,
      now: () => new Date("2026-11-23T09:00:00Z"),
    });
    const next = await store.save(
      {
        processed: { fresh: "2026-11-20T00:00:00Z", old: "2026-10-01T00:00:00Z" },
        failures: { f: { count: 1, lastAt: "2026-11-22T00:00:00Z" }, g: { count: 2, lastAt: "2026-09-01T00:00:00Z" } },
      },
      "42",
    );
    expect(next).toBe("43");
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/upload/storage/v1/b/fb-state/o");
    expect(url.searchParams.get("ifGenerationMatch")).toBe("42");
    expect(url.searchParams.get("name")).toBe(STATE_OBJECT);
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      processed: { fresh: "2026-11-20T00:00:00Z" },
      failures: { f: { count: 1, lastAt: "2026-11-22T00:00:00Z" } },
    });
  });

  it("returns null when someone else saved first (412)", async () => {
    const store = new GcsProcessedStore({
      bucket: "b",
      getAccessToken: async () => "t",
      fetch: fakeFetch(() => new Response("", { status: 412 })).fn,
    });
    expect(await store.save({ processed: {}, failures: {} }, "1")).toBeNull();
  });

  it("prunes by age", () => {
    expect(prune({ processed: { a: "not a date" }, failures: {} }, new Date()).processed).toEqual({});
  });
});
