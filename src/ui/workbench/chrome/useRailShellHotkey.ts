import { useEffect } from "react";
import { useLayoutMax, useLayoutPort } from "@/stores/workbench/layout";
import { getActiveViewSlotLocks, isLeftRailToggleLocked } from "@/stores/workbench/layout/viewSlotLocks";
import {
  getRailShellState,
  setRailShellMode,
} from "@/stores/workbench/railShell";
import { editorScopeOf } from "@/ui/workbench/overlays/afterEditorKeyHandled";

/** Cmd/Ctrl+B toggles the left rail between expanded and the 46px icon spine,
 * keeping the collapsed spine visible (restoring left if it was ever closed).
 * Refuses to mutate the shared Projects rail preference during a locked
 * takeover (e.g. Settings or Coding Mode). */
export function useRailShellHotkey() {
  const layout = useLayoutPort();
  const { setSlotOpen } = useLayoutMax();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "b") return;
      // The editor owns this chord even if its current keymap leaves it
      // unhandled. Do not turn that into a global rail action.
      if (editorScopeOf(event.target)) return;
      if (isLeftRailToggleLocked(getActiveViewSlotLocks(), layout.state)) {
        return;
      }
      event.preventDefault();
      if (layout.state.regions.left.mode !== "open") {
        setRailShellMode("expanded");
        layout.restoreRegion("left");
        setSlotOpen("left", true);
        return;
      }
      setRailShellMode(getRailShellState().mode === "expanded" ? "spine" : "expanded");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [layout, setSlotOpen]);
}
