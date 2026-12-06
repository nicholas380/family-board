import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { withTimeout } from "../abort.js";
import type { IsoDate } from "../domain/types.js";
import type { GetAccessToken } from "./google.js";
import type { SharedFileStore } from "./types.js";

/**
 * Shared PDFs and images, kept in the service's private bucket (#199), next
 * to its state, as `shared/<sha-256 of the bytes>`.
 *
 * How long a file is kept follows the items made from it, not the upload:
 * its Custom-Time is the latest date among them, and the bucket's lifecycle
 * rule (docs/email-job-setup.md, step 3) deletes it 90 days after that. Custom-Time can
 * only move later, so sharing the same file again never shortens it.
 *
 * Only ever writes new files and moves Custom-Time later: nothing here
 * overwrites or deletes a file.
 */

export const SHARED_PREFIX = "shared/";
/** A file's key: the hex SHA-256 of its bytes. */
export const SHARED_KEY = /^[0-9a-f]{64}$/;
/** Larger shared files are still read, but not kept. */
export const SHARED_KEEP_MAX_BYTES = 20 * 1024 * 1024;
/** How long the lifecycle rule keeps a file after its Custom-Time. Shown on the setup page and in tests. */
export const SHARED_KEEP_DAYS = 90;

const API = "https://storage.googleapis.com";
const REQUEST_TIMEOUT_MS = 15_000;
const PATCH_TRIES = 3;

const MetadataSchema = z.object({ metageneration: z.string(), customTime: z.string().optional() });

export function sharedFileKey(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export class GcsSharedFileStore implements SharedFileStore {
  private readonly fetch: typeof fetch;

  constructor(private readonly options: { bucket: string; getAccessToken: GetAccessToken; fetch?: typeof fetch }) {
    this.fetch = options.fetch ?? fetch;
  }

  async keep(key: string, file: { bytes: Uint8Array; mediaType: string }, keepFrom: IsoDate, options: { signal?: AbortSignal } = {}): Promise<void> {
    const name = objectName(key);
    const boundary = `fb${randomBytes(12).toString("hex")}`;
    const metadata = JSON.stringify({ name, contentType: file.mediaType, customTime: customTime(keepFrom) });
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Type: ${file.mediaType}\r\n\r\n`),
      file.bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    // ifGenerationMatch=0: only if there's no such file yet, so a kept file is never replaced.
    const params = new URLSearchParams({ uploadType: "multipart", ifGenerationMatch: "0", fields: "generation" });
    const res = await this.fetch(`${API}/upload/storage/v1/b/${encodeURIComponent(this.options.bucket)}/o?${params}`, {
      method: "POST",
      headers: { Authorization: await this.auth(), "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
      signal: withTimeout(options.signal, REQUEST_TIMEOUT_MS),
    });
    if (res.status === 412) return this.keepUntil(key, keepFrom, options);
    if (!res.ok) throw gcsError("upload", res.status);
  }

  async keepUntil(key: string, keepFrom: IsoDate, options: { signal?: AbortSignal } = {}): Promise<void> {
    const url = `${API}/storage/v1/b/${encodeURIComponent(this.options.bucket)}/o/${encodeURIComponent(objectName(key))}`;
    for (let i = 0; i < PATCH_TRIES; i++) {
      const got = await this.fetch(`${url}?fields=metageneration,customTime`, {
        headers: { Authorization: await this.auth() },
        signal: withTimeout(options.signal, REQUEST_TIMEOUT_MS),
      });
      // Gone (deleted by the lifecycle rule): nothing to keep.
      if (got.status === 404) return;
      if (!got.ok) throw gcsError("metadata", got.status);
      const meta = MetadataSchema.parse(await got.json());
      if (meta.customTime && meta.customTime.slice(0, 10) >= keepFrom) return;
      const res = await this.fetch(`${url}?${new URLSearchParams({ ifMetagenerationMatch: meta.metageneration, fields: "metageneration" })}`, {
        method: "PATCH",
        headers: { Authorization: await this.auth(), "Content-Type": "application/json" },
        body: JSON.stringify({ customTime: customTime(keepFrom) }),
        signal: withTimeout(options.signal, REQUEST_TIMEOUT_MS),
      });
      if (res.ok || res.status === 404) return;
      // Someone else changed it in between: look again.
      if (res.status === 412) continue;
      throw gcsError("keep-until", res.status);
    }
    throw gcsError("keep-until", 412);
  }

  async get(key: string): Promise<Uint8Array | null> {
    const url = `${API}/storage/v1/b/${encodeURIComponent(this.options.bucket)}/o/${encodeURIComponent(objectName(key))}?alt=media`;
    const res = await this.fetch(url, {
      headers: { Authorization: await this.auth() },
      signal: withTimeout(undefined, REQUEST_TIMEOUT_MS),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw gcsError("get", res.status);
    return new Uint8Array(await res.arrayBuffer());
  }

  private async auth() {
    return `Bearer ${await this.options.getAccessToken()}`;
  }
}

function objectName(key: string): string {
  if (!SHARED_KEY.test(key)) throw new Error("Not a shared file key");
  return SHARED_PREFIX + key;
}

/** The start of that day, UTC: the lifecycle rule counts whole days from it. */
function customTime(date: IsoDate): string {
  return `${date}T00:00:00Z`;
}

function gcsError(what: string, status: number): Error {
  return Object.assign(new Error(`GCS shared file ${what} returned ${status}`), { name: "GcsError", status });
}
