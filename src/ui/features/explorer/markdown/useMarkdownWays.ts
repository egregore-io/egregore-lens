import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { closeOverlayKind, isOverlayKindOpen } from "@/stores/workbench/overlays/overlayStore";
import { workbenchShortcutOwner } from "@/ui/workbench/overlays/workbenchShortcutOwner";

/** Written in place, the plain text, or only read. */
export type MarkdownWay = "write" | "text" | "read";

const WAYS: readonly MarkdownWay[] = ["write", "text", "read"];
const STORAGE_KEY = "lens.files.markdownWay";
/** The keys that go on to the next way. */
export const WAY_KEYS = "Ctrl K Ctrl D";

function remembered(): MarkdownWay {
  try {
    const kept = window.localStorage.getItem(STORAGE_KEY);
    return WAYS.find((way) => way === kept) ?? "write";
  } catch {
    return "write";
  }
}

/** How a Markdown file is seen. The last choice holds for every file; `show` is for this file only. */
export function useMarkdownWays(path: string | null, writable: boolean) {
  const [chosen, setChosen] = useState(remembered);
  const [here, setHere] = useState<Readonly<Record<string, MarkdownWay>>>({});
  const wanted = (path && here[path]) || chosen;
  const way: MarkdownWay = wanted === "write" && !writable ? "read" : wanted;
  const show = useCallback((next: MarkdownWay) => {
    if (path) setHere((all) => ({ ...all, [path]: next }));
  }, [path]);
  const choose = useCallback((next: MarkdownWay) => {
    setChosen(next);
    setHere({});
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Without storage the choice holds for this pane.
    }
  }, []);
  return { way, choose, show, next: nextWay(way, writable) };
}

function nextWay(way: MarkdownWay, writable: boolean): MarkdownWay {
  const ways = WAYS.filter((one) => writable || one !== "write");
  return ways[(ways.indexOf(way) + 1) % ways.length]!;
}

const CHORD_MS = 1500;

/** Ctrl+K Ctrl+D in this pane. Ctrl+K alone stays the palette's. */
export function useWayChord(pane: RefObject<HTMLElement | null>, run: (() => void) | null) {
  const latest = useRef(run);
  latest.current = run;
  const active = run !== null;
  useEffect(() => {
    if (!active) return;
    let until = 0;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (["Control", "Meta", "Shift", "Alt"].includes(event.key)) return;
      const key = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey ? event.key.toLowerCase() : "";
      if (key === "k") {
        const frame = pane.current?.closest("[data-frame-shortcut-owner]") ?? pane.current;
        const owner = workbenchShortcutOwner(event.target);
        // The same press has opened the palette already.
        until = (owner === "pane" || owner === "palette") && frame?.contains(event.target as Node) ? Date.now() + CHORD_MS : 0;
        return;
      }
      const armed = Date.now() < until;
      until = 0;
      if (!armed || key !== "d") return;
      event.preventDefault();
      event.stopPropagation();
      if (isOverlayKindOpen("command-palette")) closeOverlayKind("command-palette");
      latest.current?.();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, pane]);
}
