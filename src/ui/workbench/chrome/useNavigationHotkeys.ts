import { useEffect, useRef } from "react";
import { editorScopeOf } from "@/ui/workbench/overlays/afterEditorKeyHandled";

/**
 * v23 B-002 / B-003: Alt+Left goes Back and Alt+Right goes Forward through the
 * navigation history, workbench-wide. Text fields and editors keep the chord
 * (Alt+arrows move by word there), and a handled key elsewhere is left alone.
 */
export function useNavigationHotkeys({
  canGoBack,
  canGoForward,
  back,
  forward,
}: {
  canGoBack: boolean;
  canGoForward: boolean;
  back: () => void;
  forward: () => void;
}) {
  const latest = useRef({ canGoBack, canGoForward, back, forward });
  latest.current = { canGoBack, canGoForward, back, forward };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const target = event.target;
      if (editorScopeOf(target)) return;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.closest("input, textarea, select, [contenteditable='true'], [role='textbox']"))
      ) {
        return;
      }
      const nav = latest.current;
      if (event.key === "ArrowLeft") {
        if (!nav.canGoBack) return;
        event.preventDefault();
        nav.back();
      } else {
        if (!nav.canGoForward) return;
        event.preventDefault();
        nav.forward();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
