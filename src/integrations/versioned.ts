/**
 * A JSON value stored with a version (GCS's generation), written only if
 * nobody else has written since it was read. `GcsJsonObject` is the real one;
 * tests use an in-memory fake.
 */
export interface VersionedStore<T> {
  load(): Promise<{ value: T; generation: string }>;
  /** Returns the new generation, or null if someone else saved first. */
  save(value: T, generation: string): Promise<string | null>;
}

export const MAX_UPDATE_ATTEMPTS = 5;

/**
 * Read-modify-write with retry. Applies `change` to a fresh copy, tidies it,
 * and saves it. If someone else saved first, reloads and applies `change`
 * again, up to `attempts` times, then throws `busy()`.
 *
 * `change` may mutate its argument and return a result. If the tidied value
 * is the same as what was loaded, nothing is written.
 */
export async function updateVersioned<T, R>(
  store: VersionedStore<T>,
  change: (draft: T) => R,
  options: { tidy?: (value: T) => T; busy: () => Error; attempts?: number },
): Promise<R> {
  const attempts = options.attempts ?? MAX_UPDATE_ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { value, generation } = await store.load();
    const draft = structuredClone(value);
    const result = change(draft);
    const next = options.tidy ? options.tidy(draft) : draft;
    if (JSON.stringify(next) === JSON.stringify(value)) return result;
    if ((await store.save(next, generation)) !== null) return result;
  }
  throw options.busy();
}
