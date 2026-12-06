/**
 * Helpers for keeping work inside a deadline. Capture has a fixed time
 * budget (Alexa gives up after 8 seconds), so every outside call is either
 * given an AbortSignal or raced against one.
 */

export class DeadlineError extends Error {
  override name = "TimeoutError";
  constructor() {
    super("Deadline passed");
  }
}

/** Rejects as soon as `signal` aborts, even if `promise` ignores the signal. */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new DeadlineError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DeadlineError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** A signal that aborts at the earlier of `signal` and `ms` from now. */
export function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(0, ms));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** A signal that aborts at the given time (Date.now() milliseconds). */
export function signalAt(deadlineAt: number): AbortSignal {
  return AbortSignal.timeout(Math.max(0, deadlineAt - Date.now()));
}
