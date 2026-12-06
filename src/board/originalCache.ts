/**
 * The original email's message, files and drawn PDF pages, kept in the
 * service's memory for a few minutes (#198), so turning a PDF's pages, or
 * going from the email to an attachment and back, doesn't fetch the same
 * thing from Gmail again, or draw the same page again.
 *
 * Memory only: nothing is written anywhere, and it all goes when the
 * service stops. Every entry goes after TTL_MS, and the oldest go first once
 * the total passes MAX_BYTES. The cache never decides who may see what:
 * each request still checks the item and reads the message ID from it, and
 * only then asks here by that ID.
 *
 * Asking for something that's already on its way (the page's picture while
 * the next page is drawn ahead) waits for that same work instead of doing
 * it twice. A failure isn't kept: the next request tries again.
 */

export const ORIGINAL_CACHE_TTL_MS = 5 * 60 * 1000;
/** About two PDFs at the largest the board shows, with their pages. */
export const ORIGINAL_CACHE_MAX_BYTES = 64 * 1024 * 1024;

interface Entry {
  value: Promise<unknown>;
  /** Settled and kept: until then it's on its way. */
  done: boolean;
  bytes: number;
  expires: number;
}

export class OriginalCache {
  private readonly entries = new Map<string, Entry>();
  private total = 0;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = ORIGINAL_CACHE_TTL_MS,
    private readonly maxBytes = ORIGINAL_CACHE_MAX_BYTES,
  ) {}

  /**
   * The value for `key`, from memory if it's there and fresh, or from
   * `make`. Kept only if `keep` says so (an answer, not a failure), at the
   * size `size` gives.
   */
  async remember<T>(key: string, make: () => Promise<T>, size: (value: T) => number, keep: (value: T) => boolean = () => true): Promise<T> {
    this.sweep();
    const found = this.entries.get(key);
    if (found) {
      // Most recently used goes to the back of the queue.
      this.entries.delete(key);
      this.entries.set(key, found);
      return found.value as Promise<T>;
    }
    const value = make();
    const entry: Entry = { value, done: false, bytes: 0, expires: this.now() + this.ttlMs };
    this.entries.set(key, entry);
    try {
      const settled = await value;
      if (this.entries.get(key) !== entry) return settled;
      if (!keep(settled)) {
        this.drop(key);
        return settled;
      }
      entry.bytes = size(settled);
      entry.done = true;
      this.total += entry.bytes;
      this.trim();
      return settled;
    } catch (err) {
      if (this.entries.get(key) === entry) this.drop(key);
      throw err;
    }
  }

  /** The value for `key` if it's in memory and finished, without waiting or making it. */
  async peek<T>(key: string): Promise<T | undefined> {
    this.sweep();
    const found = this.entries.get(key);
    // Still on its way: not known yet.
    if (!found || !found.done) return undefined;
    return (await found.value) as T;
  }

  /** How much is held, for the tests. */
  get size(): { entries: number; bytes: number } {
    return { entries: this.entries.size, bytes: this.total };
  }

  private drop(key: string) {
    const e = this.entries.get(key);
    if (!e) return;
    this.total -= e.bytes;
    this.entries.delete(key);
  }

  private sweep() {
    const now = this.now();
    for (const [key, e] of this.entries) if (e.expires <= now) this.drop(key);
  }

  /** Oldest first, until it fits; an entry still on its way is skipped. */
  private trim() {
    for (const [key, e] of this.entries) {
      if (this.total <= this.maxBytes) return;
      if (e.done) this.drop(key);
    }
  }
}
