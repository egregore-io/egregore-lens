import { useEffect } from "react";
import { workbenchShortcutOwner } from "@/ui/workbench/overlays/workbenchShortcutOwner";
import {
  closeOverlayKind,
  isOverlayKindOpen,
  openOverlay,
} from "@/stores/workbench/overlays/overlayStore";

// Always-mounted capture-phase ⌘K / Ctrl+K TOGGLE for the command-palette
// overlay (K-1: cannot be hijacked by Vim or any inner editor handler, while
// still respecting active IME composition).
export function useCommandPaletteHotkey(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        const owner = workbenchShortcutOwner(event.target);
        if (owner === "terminal" || owner === "dialog") return;
        event.preventDefault();
        event.stopPropagation();
        if (isOverlayKindOpen("command-palette")) closeOverlayKind("command-palette");
        else openOverlay({ kind: "command-palette" });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);
}
