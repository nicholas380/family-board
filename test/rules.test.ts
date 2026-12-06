import { describe, expect, it } from "vitest";
import { docToText, GoogleDocRulesSource, type RulesCopy, type RulesCopyStore } from "../src/integrations/googleDocRules.js";
import { memoryLogger } from "../src/log.js";

describe("rules Doc", () => {
  it("uses the last good copy when a read fails", async () => {
    let fail = false;
    const log = memoryLogger();
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      fetchText: async () => {
        if (fail) throw new Error("Google is down");
        return "Jo is in Year 2.";
      },
      log,
    });

    const first = await rules.read();
    expect(first).toMatchObject({ text: "Jo is in Year 2.", fromFallback: false });

    fail = true;
    const second = await rules.read();
    expect(second).toMatchObject({ text: "Jo is in Year 2.", fromFallback: true });
    expect(second.fetchedAt).toEqual(first.fetchedAt);
    expect(log.lines.some((l) => l.message === "rules.using_cached_copy")).toBe(true);
  });

  it("uses the last good copy when a read is too slow", async () => {
    let slow = false;
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      readTimeoutMs: 20,
      fetchText: () => (slow ? new Promise(() => {}) : Promise.resolve("Rules v1")),
      log: memoryLogger(),
    });
    await rules.read();
    slow = true;
    expect(await rules.read()).toMatchObject({ text: "Rules v1", fromFallback: true });
  });

  it("treats an empty Doc as a failed read (a half-finished edit)", async () => {
    let text = "Rules v1";
    const rules = new GoogleDocRulesSource({ docId: "doc", fetchText: async () => text, log: memoryLogger() });
    await rules.read();
    text = "  ";
    expect(await rules.read()).toMatchObject({ text: "Rules v1", fromFallback: true });
  });

  it("carries on with no rules and a warning if there's never been a good copy", async () => {
    const log = memoryLogger();
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      fetchText: async () => {
        throw new Error("not shared");
      },
      log,
    });
    expect(await rules.read()).toEqual({ text: "", fromFallback: true, fetchedAt: null });
    expect(log.lines).toContainEqual(expect.objectContaining({ severity: "ERROR", message: "rules.unavailable_no_copy" }));
  });

  it("carries on with no rules if RULES_DOC_ID isn't set", async () => {
    const rules = new GoogleDocRulesSource({ docId: undefined, log: memoryLogger() });
    expect(await rules.read()).toEqual({ text: "", fromFallback: true, fetchedAt: null });
  });

  it("flattens paragraphs and tables to plain text", () => {
    const para = (t: string) => ({ paragraph: { elements: [{ textRun: { content: t } }] } });
    const text = docToText([
      para("People\n"),
      {
        table: {
          tableRows: [
            { tableCells: [{ content: [para("Jo\n")] }, { content: [para("Year 2\n")] }] },
          ],
        },
      },
      { sectionBreak: {} },
    ]);
    expect(text).toBe("People\nJo | Year 2\n");
  });
});

describe("rules Doc failures in the logs", () => {
  const DOC_TEXT = "Secret family rule: Jo's PIN is 1234";
  const para = (t: string) => ({ paragraph: { elements: [{ textRun: { content: t } }] } });
  const ok = () => new Response(JSON.stringify({ body: { content: [para(DOC_TEXT)] } }), { status: 200 });
  const serviceDisabled = () =>
    new Response(
      JSON.stringify({
        error: {
          code: 403,
          message: `Google Docs API has not been used in project 123 before or it is disabled. ${DOC_TEXT}`,
          status: "PERMISSION_DENIED",
          details: [
            { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "SERVICE_DISABLED", domain: "googleapis.com", metadata: { consumer: "projects/123" } },
          ],
        },
      }),
      { status: 403 },
    );

  function source(responses: (() => Response)[]) {
    const log = memoryLogger();
    let i = 0;
    const rules = new GoogleDocRulesSource({
      docId: "doc-id",
      getAccessToken: async () => "ya29.secret-token",
      fetch: (async () => responses[Math.min(i++, responses.length - 1)]!()) as typeof fetch,
      log,
    });
    return { rules, log };
  }

  it("logs an ERROR with Google's status and reason when there's no copy to fall back on", async () => {
    const { rules, log } = source([serviceDisabled]);
    expect(await rules.read()).toEqual({ text: "", fromFallback: true, fetchedAt: null });
    expect(log.lines).toEqual([
      {
        severity: "ERROR",
        message: "rules.unavailable_no_copy",
        fields: { error: "DocsApiError (403)", status: 403, googleStatus: "PERMISSION_DENIED", reason: "SERVICE_DISABLED" },
      },
    ]);
  });

  it("logs a WARNING, with the same detail, when it falls back to a cached copy", async () => {
    const { rules, log } = source([ok, serviceDisabled]);
    await rules.read();
    expect(await rules.read()).toMatchObject({ text: DOC_TEXT, fromFallback: true });
    const line = log.lines.find((l) => l.message === "rules.using_cached_copy")!;
    expect(line.severity).toBe("WARNING");
    expect(line.fields).toMatchObject({ status: 403, googleStatus: "PERMISSION_DENIED", reason: "SERVICE_DISABLED" });
  });

  it("logs NOT_FOUND, and copes with a body that isn't JSON", async () => {
    const notFound = () => new Response(JSON.stringify({ error: { code: 404, status: "NOT_FOUND", message: "Requested entity was not found." } }), { status: 404 });
    const html = () => new Response("<html>Bad gateway</html>", { status: 502 });
    const a = source([notFound]);
    await a.rules.read();
    expect(a.log.lines[0]!.fields).toEqual({ error: "DocsApiError (404)", status: 404, googleStatus: "NOT_FOUND", reason: null });
    const b = source([html]);
    await b.rules.read();
    expect(b.log.lines[0]!.fields).toEqual({ error: "DocsApiError (502)", status: 502, googleStatus: null, reason: null });
  });

  it("never logs the Doc's text, the token, the message or anything that isn't a Google code", async () => {
    const odd = () =>
      new Response(JSON.stringify({ error: { status: "permission denied for " + DOC_TEXT, details: [{ reason: DOC_TEXT }] } }), { status: 403 });
    const { rules, log } = source([ok, serviceDisabled, odd]);
    await rules.read();
    await rules.read();
    await rules.read();
    const fresh = source([odd]);
    await fresh.rules.read();
    const all = JSON.stringify([...log.lines, ...fresh.log.lines]);
    for (const secret of ["Secret family rule", "1234", "ya29", "has not been used", "projects/123"]) {
      expect(all).not.toContain(secret);
    }
    expect(fresh.log.lines[0]!.fields).toMatchObject({ googleStatus: null, reason: null });
  });
});

describe("rules Doc: the stored copy for cold starts", () => {
  /** An in-memory store standing in for the bucket. */
  function memoryStore(initial: RulesCopy | null) {
    const saves: RulesCopy[] = [];
    let current = initial;
    const store: RulesCopyStore = {
      load: async () => current,
      save: async (copy) => {
        saves.push(copy);
        current = copy;
      },
    };
    return { store, saves };
  }
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const STORED: RulesCopy = { text: "Stored rules", fetchedAt: "2026-11-22T09:00:00.000Z" };

  it("uses the live Doc on a cold start when it's quick, and saves it if it changed", async () => {
    const log = memoryLogger();
    const { store, saves } = memoryStore(STORED);
    const rules = new GoogleDocRulesSource({ docId: "doc", fetchText: async () => "Live rules", store, log });
    expect(await rules.read()).toMatchObject({ text: "Live rules", fromFallback: false });
    await settle();
    expect(saves.map((s) => s.text)).toEqual(["Live rules"]);
    expect(log.lines).toContainEqual(expect.objectContaining({ message: "rules.read", fields: expect.objectContaining({ source: "doc" }) }));
  });

  it("doesn't write the copy again when the text hasn't changed", async () => {
    const { store, saves } = memoryStore({ ...STORED, text: "Same rules" });
    const rules = new GoogleDocRulesSource({ docId: "doc", fetchText: async () => "Same rules", store, log: memoryLogger() });
    await rules.read();
    await rules.read();
    await settle();
    expect(saves).toEqual([]);
  });

  it("uses the stored copy straight away when the live Doc is slow, then picks up the live one", async () => {
    const log = memoryLogger();
    let release: (text: string) => void = () => {};
    let calls = 0;
    const { store } = memoryStore(STORED);
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      freshWaitMs: 30,
      fetchText: () => {
        calls++;
        return calls === 1 ? new Promise<string>((r) => (release = r)) : Promise.resolve("Live rules");
      },
      store,
      log,
    });
    const started = Date.now();
    const first = await rules.read({ timeoutMs: 1500 });
    expect(Date.now() - started).toBeLessThan(300);
    expect(first).toMatchObject({ text: "Stored rules", fromFallback: true, refreshing: true });
    expect(first.fetchedAt?.toISOString()).toBe(STORED.fetchedAt);
    expect(log.lines).toContainEqual(expect.objectContaining({ message: "rules.read", fields: expect.objectContaining({ source: "stored" }) }));

    release("Live rules");
    await settle();
    expect(log.lines.some((l) => l.message === "rules.refreshed")).toBe(true);
    expect(await rules.read()).toMatchObject({ text: "Live rules", fromFallback: false });
  });

  it("uses the stored copy, with a warning, when the live Doc fails", async () => {
    const log = memoryLogger();
    const { store } = memoryStore(STORED);
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      fetchText: async () => {
        throw new Error("Google is down");
      },
      store,
      log,
    });
    const read = await rules.read();
    expect(read).toMatchObject({ text: "Stored rules", fromFallback: true });
    expect(read.refreshing).toBeUndefined();
    expect(log.lines).toContainEqual(expect.objectContaining({ severity: "WARNING", message: "rules.using_stored_copy" }));
    expect(log.lines.some((l) => l.severity === "ERROR")).toBe(false);
  });

  it("waits for the live Doc as usual when nothing is stored yet", async () => {
    const { store, saves } = memoryStore(null);
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      freshWaitMs: 10,
      fetchText: () => new Promise((r) => setTimeout(() => r("Live rules"), 60)),
      store,
      log: memoryLogger(),
    });
    expect(await rules.read({ timeoutMs: 1500 })).toMatchObject({ text: "Live rules", fromFallback: false });
    await settle();
    expect(saves.map((s) => s.text)).toEqual(["Live rules"]);
  });

  it("still reports no rules, as an ERROR, when nothing is stored and the Doc fails", async () => {
    const log = memoryLogger();
    const { store } = memoryStore(null);
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      fetchText: async () => {
        throw new Error("not shared");
      },
      store,
      log,
    });
    expect(await rules.read()).toEqual({ text: "", fromFallback: true, fetchedAt: null });
    expect(log.lines).toContainEqual(expect.objectContaining({ severity: "ERROR", message: "rules.unavailable_no_copy" }));
  });

  it("carries on if the store itself can't be read", async () => {
    const log = memoryLogger();
    const store: RulesCopyStore = {
      load: async () => {
        throw new Error("bucket missing");
      },
      save: async () => {},
    };
    const rules = new GoogleDocRulesSource({ docId: "doc", fetchText: async () => "Live rules", store, log });
    expect(await rules.read()).toMatchObject({ text: "Live rules", fromFallback: false });
    await settle();
    expect(log.lines.some((l) => l.message === "rules.stored_copy_unavailable")).toBe(true);
  });

  it("never logs the rules text", async () => {
    const log = memoryLogger();
    const secret = "Jo's PIN is 1234";
    const { store } = memoryStore({ text: secret, fetchedAt: STORED.fetchedAt });
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      fetchText: async () => {
        throw new Error(secret);
      },
      store,
      log,
    });
    await rules.read();
    expect(JSON.stringify(log.lines)).not.toContain("1234");
  });
});

describe("rules Doc: preferCopy (Alexa)", () => {
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it("returns the copy in memory at once, then picks up an edit for the next request", async () => {
    let text = "Rules v1";
    let release: () => void = () => {};
    let slow = false;
    const log = memoryLogger();
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      fetchText: () =>
        slow ? new Promise<string>((r) => (release = () => r(text))) : Promise.resolve(text),
      log,
    });
    await rules.read();

    text = "Rules v2";
    slow = true;
    const started = Date.now();
    expect(await rules.read({ preferCopy: true })).toMatchObject({ text: "Rules v1", fromFallback: false });
    expect(Date.now() - started).toBeLessThan(50);
    expect(log.lines).toContainEqual(expect.objectContaining({ message: "rules.read", fields: expect.objectContaining({ source: "memory" }) }));

    release();
    await settle();
    expect(await rules.read({ preferCopy: true })).toMatchObject({ text: "Rules v2" });
  });

  it("runs only one background fetch at a time", async () => {
    let calls = 0;
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      fetchText: () => {
        calls++;
        return calls === 1 ? Promise.resolve("Rules") : new Promise<string>(() => {});
      },
      log: memoryLogger(),
    });
    await rules.read();
    await rules.read({ preferCopy: true });
    await rules.read({ preferCopy: true });
    await rules.read({ preferCopy: true });
    expect(calls).toBe(2);
  });

  it("keeps the copy, with a warning, when the background fetch fails", async () => {
    let fail = false;
    const log = memoryLogger();
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      fetchText: async () => {
        if (fail) throw new Error("Google is down");
        return "Rules";
      },
      log,
    });
    await rules.read();
    fail = true;
    await rules.read({ preferCopy: true });
    await settle();
    expect(log.lines.some((l) => l.message === "rules.refresh_failed")).toBe(true);
    expect(await rules.read({ preferCopy: true })).toMatchObject({ text: "Rules" });
  });

  it("lets the background refresh take longer than a read someone waits on (#120)", async () => {
    const log = memoryLogger();
    let slow = false;
    const doc = (text: string) => ({ body: { content: [{ paragraph: { elements: [{ textRun: { content: `${text}\n` } }] } }] } });
    const fakeFetch = (async (_url: unknown, init?: RequestInit) => {
      if (slow) {
        // Slower than the 30 ms read limit, quicker than the refresh limit; gives up if aborted.
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 100);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(init.signal!.reason);
          });
        });
      }
      return new Response(JSON.stringify(doc(slow ? "Rules v2" : "Rules v1")), { status: 200 });
    }) as typeof fetch;
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      readTimeoutMs: 30,
      getAccessToken: async () => "tok",
      fetch: fakeFetch,
      log,
    });
    await rules.read();
    slow = true;
    expect(await rules.read({ preferCopy: true })).toMatchObject({ text: "Rules v1" });
    await new Promise((r) => setTimeout(r, 200));
    expect(log.lines.some((l) => l.message === "rules.refreshed")).toBe(true);
    expect(log.lines.some((l) => l.message === "rules.refresh_failed")).toBe(false);
    expect(await rules.read({ preferCopy: true })).toMatchObject({ text: "Rules v2" });
  });

  it("on a cold start, uses the stored copy without waiting for the live Doc", async () => {
    const stored: RulesCopy = { text: "Stored rules", fetchedAt: "2026-11-22T09:00:00.000Z" };
    const store: RulesCopyStore = { load: async () => stored, save: async () => {} };
    const rules = new GoogleDocRulesSource({
      docId: "doc",
      fetchText: () => new Promise<string>((r) => setTimeout(() => r("Live rules"), 100)),
      store,
      log: memoryLogger(),
    });
    const started = Date.now();
    expect(await rules.read({ preferCopy: true })).toMatchObject({ text: "Stored rules" });
    expect(Date.now() - started).toBeLessThan(80);
  });

  it("with no copy anywhere, waits for the live Doc as usual", async () => {
    const rules = new GoogleDocRulesSource({ docId: "doc", fetchText: async () => "Live rules", log: memoryLogger() });
    expect(await rules.read({ preferCopy: true })).toMatchObject({ text: "Live rules", fromFallback: false });
  });
});
