import { useEffect } from "react";
import { useLayoutMax, useLayoutPort } from "@/stores/workbench/layout";
import {
  getRailShellState,
  setRailShellMode,
} from "@/stores/workbench/railShell";
import { editorScopeOf } from "@/ui/workbench/overlays/afterEditorKeyHandled";

/** Cmd/Ctrl+B steps the left rail through its collapse ladder:
 * expanded → spine → hidden → expanded (restoring always lands on the full
 * panel — if you're asking for the rail back, you want the panel). */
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
      event.preventDefault();
      if (layout.state.regions.left.mode !== "open") {
        setRailShellMode("expanded");
        layout.restoreRegion("left");
        setSlotOpen("left", true);
        return;
      }
      if (getRailShellState().mode === "expanded") {
        setRailShellMode("spine");
        return;
      }
      layout.closeRegion("left");
      setSlotOpen("left", false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [layout, setSlotOpen]);
}
