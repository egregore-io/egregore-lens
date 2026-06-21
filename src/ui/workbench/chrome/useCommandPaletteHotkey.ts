import { useEffect } from "react";
import {
  closeOverlayKind,
  isOverlayKindOpen,
  openOverlay,
} from "@/stores/workbench/overlays/overlayStore";

// Always-mounted ⌘K / Ctrl+K TOGGLE for the command-palette overlay.
export function useCommandPaletteHotkey(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (isOverlayKindOpen("command-palette")) closeOverlayKind("command-palette");
        else openOverlay({ kind: "command-palette" });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
