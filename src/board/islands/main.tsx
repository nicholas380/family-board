/** @jsxImportSource preact */
import { h, render, type ComponentType } from "preact";
import { pending } from "./api.js";
import { islands } from "./registry.js";

/**
 * Mounts the board's islands. Each one is server HTML wrapped in
 * <div data-island="name">, with its props in the
 * <script type="application/json"> straight after it. The component renders
 * into a fresh element first; only if that works does it replace the server
 * HTML, so a failure anywhere leaves the plain forms in place.
 *
 * BOARD_SCRIPT calls window.fbIslands.mount again after it swaps the page in
 * place, and unmount before. It also asks fbIslands.busy() before its
 * regular reload, so an action on its way, a half-written note or the add
 * box's "Loo roll → Shopping" line isn't lost, and nothing reloads while
 * the mic is recording or showing "Heard: …" (.micbox). pending() is just
 * the actions on their way, which the reload waits for however long (#124).
 */

const MOUNTED = "data-island-mounted";

function propsFor(node: Element): unknown {
  const next = node.nextElementSibling;
  if (!next || next.tagName !== "SCRIPT" || next.getAttribute("type") !== "application/json") return null;
  return JSON.parse(next.textContent || "null");
}

export function mount(scope: ParentNode, registry: Record<string, ComponentType<any>> = islands): number {
  const nodes = scope.querySelectorAll("[data-island]");
  let mounted = 0;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node.getAttribute(MOUNTED)) continue;
    const component = registry[node.getAttribute("data-island") || ""];
    if (!component) continue;
    try {
      const props = propsFor(node);
      if (!props) continue;
      const holder = document.createElement("div");
      holder.className = "island-root";
      render(h(component, props as object), holder);
      while (node.firstChild) node.removeChild(node.firstChild);
      node.appendChild(holder);
      node.setAttribute(MOUNTED, "1");
      mounted++;
    } catch (err) {
      // The server HTML stays.
      if (window.console && console.error) console.error("island failed", err);
    }
  }
  return mounted;
}

export function unmount(scope: ParentNode): void {
  const holders = scope.querySelectorAll(".island-root");
  for (let i = 0; i < holders.length; i++) render(null, holders[i]!);
}

declare global {
  interface Window {
    fbIslands?: { mount: typeof mount; unmount: typeof unmount; busy: () => boolean; pending: () => number };
  }
}

/** For the speed check on /board/screen (#202): when the bundle started running, and when the board was ready. */
function mark(name: string): void {
  if (typeof performance !== "undefined" && performance.mark) performance.mark(name);
}

if (typeof window !== "undefined" && typeof document !== "undefined" && "querySelectorAll" in document) {
  mark("fb-islands-start");
  window.fbIslands = { mount, unmount, busy: () => pending() > 0 || document.querySelector(".notebox, .addline, .micbox") !== null, pending };
  mount(document);
  mark("fb-islands-ready");
}
