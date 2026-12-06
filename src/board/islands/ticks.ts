/**
 * Ticks between islands (#104). When a task is ticked done in a list (Home
 * or Tasks), its Inbox row goes too, and comes back if the tick is undone.
 * Each island keeps its own rows, so the list says so with a DOM event and
 * the Inbox listens. The next refresh draws the same from the server.
 */

const EVENT = "fb:task-ticked";

export interface Tick {
  id: string;
  /** True when ticked done, false when the tick was undone. */
  done: boolean;
}

export function announceTick(tick: Tick): void {
  document.dispatchEvent(new CustomEvent<Tick>(EVENT, { detail: tick }));
}

/** Calls `handler` for every tick; returns the unsubscribe. */
export function onTick(handler: (tick: Tick) => void): () => void {
  const listener = (e: Event) => handler((e as CustomEvent<Tick>).detail);
  document.addEventListener(EVENT, listener);
  return () => document.removeEventListener(EVENT, listener);
}
