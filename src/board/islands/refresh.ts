import { pending } from "./api.js";

/**
 * After a Confirm, the confirmed row belongs somewhere else (out of Needs
 * sorting, into its project), so the tab is refreshed soon after rather than
 * waiting for the regular minute. It waits while anything is mid-way: an
 * action on its way, an Undo showing, a note or picker open, the mic
 * recording or showing what it heard, or someone typing, so a refresh never takes those away.
 *
 * The refresh itself is BOARD_SCRIPT's (window.fbBoard.refresh): it swaps
 * the page in place and keeps the scroll position.
 */

export const REFRESH_AFTER_CONFIRM_MS = 2000;
/** How often to look again while something is mid-way. */
export const RECHECK_MS = 1000;

let timer: ReturnType<typeof setTimeout> | null = null;

/** Nothing in the islands is mid-way. */
export function quiet(doc: Document = document): boolean {
  if (pending() > 0) return false;
  if (doc.querySelector(".island-root .row.busy, .island-root .notebox, .island-root .picker, .island-root .micbox")) return false;
  // A change's Undo doesn't hold the refresh: the address keeps it, so the message bar offers it afterwards.
  const undos = doc.querySelectorAll(".island-root .undo");
  for (let i = 0; i < undos.length; i++) if (!undos[i]!.parentElement?.classList.contains("changed")) return false;
  const el = doc.activeElement;
  return !(el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA"));
}

/** Refreshes the tab about 2 seconds from now, or as soon after as it's quiet. Several calls make one refresh. */
export function refreshSoon(): void {
  if (timer !== null) return;
  const wait = (ms: number) => {
    timer = setTimeout(() => {
      if (!quiet()) return wait(RECHECK_MS);
      timer = null;
      refreshPage();
    }, ms);
  };
  wait(REFRESH_AFTER_CONFIRM_MS);
}

/** For tests. */
export function cancelRefresh(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
}

function refreshPage(): void {
  const board = window.fbBoard;
  if (board) return board.refresh();
  // Without BOARD_SCRIPT: an ordinary reload, which comes back at the same place (?y=).
  const url = new URL(window.location.href);
  url.searchParams.delete("msg");
  url.searchParams.delete("undo");
  url.searchParams.set("y", String(Math.round(window.pageYOffset || 0)));
  window.location.replace(url.pathname + url.search);
}

declare global {
  interface Window {
    /** Set by BOARD_SCRIPT. */
    fbBoard?: { refresh: (address?: string) => void; load?: (url: string) => void; visit?: (url: string) => void };
  }
}
