import { useLayoutEffect, useRef, type RefObject } from "react";
import type { SurfaceInstanceStateContract } from "@/ui/workbench/contracts";

const tree = [".explorer-browser-scroll", ".file-tree", ".pane-list-scroll"];
const readers = [".cm-scroller", ".table-view", ".markdown-file-preview", ".pdf-stage", ".file-image-preview-stage"];
const limit = 32;

function positions(state: SurfaceInstanceStateContract) {
  const entries = state.snapshot.filesScroll;
  const result = new Map<string, number>();
  if (Array.isArray(entries)) {
    for (const item of entries.slice(-limit)) {
      if (Array.isArray(item) && typeof item[0] === "string" && Number.isFinite(item[1]) && item[1] >= 0) {
        result.set(item[0], item[1]);
      }
    }
  }
  return result;
}

/** Restore only until the delayed reader or virtual tree can reach the offset.
 * A subsequent user scroll takes precedence over any outstanding restoration. */
export function useFilesScroll(root: RefObject<HTMLElement | null>, state: SurfaceInstanceStateContract | undefined,
  path: string | null, browsing: boolean) {
  const latest = useRef(state);
  useLayoutEffect(() => { latest.current = state; });
  const available = Boolean(state);
  useLayoutEffect(() => {
    const host = root.current;
    if (!host || !available || !latest.current) return;
    const saved = positions(latest.current);
    const selectors = [...tree, ...(path && !browsing ? readers : [])];
    const key = (selector: string) => tree.includes(selector) ? selector : selector + ":" + path;
    const pending = new Set(selectors.filter(selector => saved.get(key(selector))));
    const changed = new Map<string, number>();
    let timer: number | undefined;
    const flush = () => {
      window.clearTimeout(timer);
      if (!changed.size || !latest.current) return;
      const next = positions(latest.current);
      for (const [id, top] of changed) {
        next.delete(id);
        if (top) next.set(id, top);
      }
      changed.clear();
      latest.current.patch({ filesScroll: [...next].slice(-limit) });
    };
    // CodeMirror replaces its estimated line heights on the first frame.
    // Applying an offset before that measurement compounds drift on every boot.
    let measuredCode: HTMLElement | null = null;
    let frame = 0;
    let stabilize = 0;
    const stopStabilizing = () => {
      if (stabilize) cancelAnimationFrame(stabilize);
      stabilize = 0;
    };
    const inputs = ["wheel", "pointerdown", "touchstart", "keydown"];
    for (const type of inputs) host.addEventListener(type, stopStabilizing, true);
    const observer = new MutationObserver(restore);
    function restore() {
      for (const selector of pending) {
        const node = host?.querySelector<HTMLElement>(selector);
        if (!node) continue;
        if (selector === ".cm-scroller" && node.clientHeight && measuredCode !== node) {
          if (!frame) frame = requestAnimationFrame(() => {
            frame = requestAnimationFrame(() => {
              frame = 0;
              measuredCode = node;
              restore();
            });
          });
          continue;
        }
        const top = saved.get(key(selector))!;
        if (node.clientHeight && node.scrollHeight - node.clientHeight < top) continue;
        node.scrollTop = top;
        if (node.scrollTop === top) {
          pending.delete(selector);
          // Measuring newly visible rows also adjusts the scroll anchor.
          // Keep the original offset for that pass unless the user intervenes.
          if (node === measuredCode) {
            let remaining = 3;
            const settle = () => {
              if (!node.isConnected) return;
              if (node.scrollTop !== top) node.scrollTop = top;
              stabilize = --remaining ? requestAnimationFrame(settle) : 0;
            };
            stabilize = requestAnimationFrame(settle);
          }
        }
      }
      if (!pending.size) observer.disconnect();
    }
    const scroll = (event: Event) => {
      const node = event.target;
      if (!(node instanceof HTMLElement)) return;
      const selector = selectors.find(value => node.matches(value));
      if (!selector || !node.isConnected) return;
      pending.delete(selector);
      changed.set(key(selector), node.scrollTop);
      window.clearTimeout(timer);
      timer = window.setTimeout(flush, 120);
    };
    host.addEventListener("scroll", scroll, true);
    window.addEventListener("pagehide", flush);
    restore();
    if (pending.size) observer.observe(host, { childList: true, subtree: true });
    const stop = window.setTimeout(() => observer.disconnect(), 5000);
    return () => {
      window.clearTimeout(stop);
      if (frame) cancelAnimationFrame(frame);
      stopStabilizing();
      for (const type of inputs) host.removeEventListener(type, stopStabilizing, true);
      observer.disconnect();
      window.removeEventListener("pagehide", flush);
      host.removeEventListener("scroll", scroll, true);
      flush();
    };
  }, [root, path, available, browsing]);
}
