import { describe, expect, it } from "vitest";
import { GcsSharedFileStore, sharedFileKey } from "../src/integrations/gcsSharedFiles.js";

/** A small in-memory GCS: objects with Custom-Time and metageneration, answering as the JSON API does. */
function fakeGcs() {
  const objects = new Map<string, { bytes: Uint8Array; customTime: string | null; metageneration: number }>();
  const requests: { method: string; url: string }[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    requests.push({ method, url: url.pathname + url.search });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (method === "POST" && url.pathname === "/upload/storage/v1/b/bucket/o") {
      expect(url.searchParams.get("uploadType")).toBe("multipart");
      const body = Buffer.from(init!.body as Uint8Array);
      const meta = JSON.parse(/\r\n\r\n(\{.*?\})\r\n/s.exec(body.toString("latin1"))![1]!) as { name: string; customTime: string };
      if (url.searchParams.get("ifGenerationMatch") === "0" && objects.has(meta.name)) return json({}, 412);
      const boundary = /boundary=(\S+)/.exec(new Headers(init!.headers).get("Content-Type")!)![1]!;
      const parts = body.toString("latin1").split(`--${boundary}`);
      const media = parts[2]!.slice(parts[2]!.indexOf("\r\n\r\n") + 4, -2);
      objects.set(meta.name, { bytes: new Uint8Array(Buffer.from(media, "latin1")), customTime: meta.customTime, metageneration: 1 });
      return json({ generation: "1" });
    }
    const m = /^\/storage\/v1\/b\/bucket\/o\/(.+)$/.exec(url.pathname);
    if (!m) return json({}, 400);
    const name = decodeURIComponent(m[1]!);
    const o = objects.get(name);
    if (!o) return json({}, 404);
    if (method === "GET" && url.searchParams.get("alt") === "media") return new Response(o.bytes as Uint8Array<ArrayBuffer>);
    if (method === "GET") return json({ metageneration: String(o.metageneration), ...(o.customTime ? { customTime: o.customTime.replace("Z", ".000Z") } : {}) });
    if (method === "PATCH") {
      if (url.searchParams.get("ifMetagenerationMatch") !== String(o.metageneration)) return json({}, 412);
      const { customTime } = JSON.parse(String(init!.body)) as { customTime: string };
      // GCS refuses to move Custom-Time earlier.
      if (o.customTime && customTime < o.customTime) return json({}, 400);
      o.customTime = customTime;
      o.metageneration++;
      return json({ metageneration: String(o.metageneration) });
    }
    return json({}, 405);
  }) as typeof fetch;
  return { fn, objects, requests };
}

const PDF = new Uint8Array(Buffer.from("%PDF-1.7\nletter\r\n--not-a-boundary\nbinary \u0000ÿ"));
const KEY = sharedFileKey(PDF);

function store() {
  const gcs = fakeGcs();
  return { gcs, files: new GcsSharedFileStore({ bucket: "bucket", getAccessToken: async () => "token", fetch: gcs.fn }) };
}

describe("GcsSharedFileStore (#199)", () => {
  it("names a file by the SHA-256 of its bytes, under shared/", () => {
    expect(KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(sharedFileKey(new Uint8Array([1, 2]))).not.toBe(KEY);
  });

  it("saves a new file only if there isn't one, with its Custom-Time, and reads it back as it was", async () => {
    const { gcs, files } = store();
    await files.keep(KEY, { bytes: PDF, mediaType: "application/pdf" }, "2027-07-21");
    expect(gcs.requests[0]!.url).toContain("ifGenerationMatch=0");
    expect(gcs.objects.get(`shared/${KEY}`)).toMatchObject({ customTime: "2027-07-21T00:00:00Z" });
    expect(await files.get(KEY)).toEqual(PDF);
  });

  it("sharing it again moves Custom-Time later, never earlier, and never uploads it again", async () => {
    const { gcs, files } = store();
    await files.keep(KEY, { bytes: PDF, mediaType: "application/pdf" }, "2027-03-01");
    await files.keep(KEY, { bytes: PDF, mediaType: "application/pdf" }, "2026-12-01");
    expect(gcs.objects.get(`shared/${KEY}`)!.customTime).toBe("2027-03-01T00:00:00Z");
    expect(gcs.requests.filter((r) => r.method === "PATCH")).toHaveLength(0);
    await files.keepUntil(KEY, "2027-07-21");
    expect(gcs.objects.get(`shared/${KEY}`)!.customTime).toBe("2027-07-21T00:00:00Z");
    expect(gcs.requests.filter((r) => r.method === "POST")).toHaveLength(2);
    expect(gcs.requests.some((r) => r.method === "DELETE")).toBe(false);
  });

  it("says null for a file that's gone, and keepUntil leaves it gone", async () => {
    const { gcs, files } = store();
    expect(await files.get(KEY)).toBeNull();
    await files.keepUntil(KEY, "2027-01-01");
    expect(gcs.objects.size).toBe(0);
  });

  it("refuses anything that isn't a key, so no other object can be named", async () => {
    const { gcs, files } = store();
    await expect(files.get("../state/board.json")).rejects.toThrow("Not a shared file key");
    await expect(files.keepUntil("A".repeat(64), "2027-01-01")).rejects.toThrow("Not a shared file key");
    expect(gcs.requests).toHaveLength(0);
  });
});
