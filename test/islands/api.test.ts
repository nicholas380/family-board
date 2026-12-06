// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { pending, sendAction } from "../../src/board/islands/api.js";
import type { ApiResult } from "../../src/board/shared.js";

afterEach(() => vi.unstubAllGlobals());

const call = (action: string, body: Record<string, string>) =>
  new Promise<ApiResult>((resolve) => sendAction(action, body, "tok", resolve));

describe("sendAction", () => {
  it("posts JSON with the CSRF header and passes the answer on", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, outcome: "done" }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    const p = call("complete", { kind: "task", id: "t1" });
    expect(pending()).toBe(1);
    expect(await p).toEqual({ ok: true, outcome: "done" });
    expect(pending()).toBe(0);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/board/api/actions/complete");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("tok");
    expect(JSON.parse(init.body as string)).toEqual({ kind: "task", id: "t1" });
  });

  it("passes on a refusal as it is", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ok: false, outcome: "not-allowed" }), { status: 403 }));
    expect(await call("delete", { kind: "task", id: "t1" })).toEqual({ ok: false, outcome: "not-allowed" });
  });

  it("calls anything else a failure: no network, or a page that isn't JSON", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await call("complete", { kind: "task", id: "t1" })).toEqual({ ok: false, outcome: "failed" });
    vi.stubGlobal("fetch", async () => new Response("<html>Sign in</html>", { status: 200 }));
    expect(await call("complete", { kind: "task", id: "t1" })).toEqual({ ok: false, outcome: "failed" });
    expect(pending()).toBe(0);
  });
});
