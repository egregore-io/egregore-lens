/**
 * The frame's keyboard shortcuts, registered from the same action list the
 * buttons and menus use (SURFACE_FRAME_SHORTCUTS), for the ACTIVE surface:
 *
 *   Ctrl+K Ctrl+M expand · Ctrl+\ split right · Ctrl+Shift+\ split down
 *   Ctrl+K Ctrl+T move to main · Ctrl+K Ctrl+F pop out · Ctrl+K Ctrl+O own window
 *   Ctrl+K Ctrl+L copy link · Ctrl+W close
 *
 * Ctrl+K alone still toggles the command palette; a chord key pressed within
 * 1.5 s closes the palette again and runs the frame action instead.
 */
import { useEffect } from "react";
import type { LayoutPort } from "@/ports";
import {
  closeOverlayKind,
  isOverlayKindOpen,
} from "@/stores/workbench/overlays/overlayStore";
import { afterEditorKeyHandled } from "@/ui/workbench/overlays/afterEditorKeyHandled";
import { workbenchShortcutOwner } from "@/ui/workbench/overlays/workbenchShortcutOwner";
import { readSurfaceHeader } from "./surfaceHeader";
import { surfaceFrameActions, type SurfaceFrameActionId } from "./surfaceFrameActions";
import { placementOfTiledSurface, surfaceFramePolicyFor } from "./surfaceFrameLayout";

const CHORD_MS = 1500;

const CHORD_KEYS: Readonly<Record<string, SurfaceFrameActionId>> = {
  m: "expand",
  t: "move-to-main",
  f: "pop-out",
  o: "pop-out-window",
  l: "copy-link",
};

/** The action a key event asks for (pure; `chordArmed` after a Ctrl+K). */
export function frameActionForKey(
  event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
  chordArmed: boolean,
): SurfaceFrameActionId | "arm-chord" | null {
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if (chordArmed && mod && !event.shiftKey && !event.altKey && CHORD_KEYS[key]) return CHORD_KEYS[key]!;
  if (!mod || event.altKey) return null;
  if (key === "k" && !event.shiftKey) return "arm-chord";
  if (event.code === "Backslash" || key === "\\" || key === "|") {
    return event.shiftKey ? "split-down" : "split-right";
  }
  if (key === "w" && !event.shiftKey) return "close";
  return null;
}

/** Run a frame action on the active surface; false when it cannot apply. */
export function runFrameActionOnActiveSurface(port: LayoutPort, id: SurfaceFrameActionId): boolean {
  const surfaceId = port.state.activeSurfaceId;
  const surface = surfaceId ? port.state.surfaces[surfaceId] : null;
  if (!surface) return false;
  const placement = placementOfTiledSurface(port, surface.id);
  if (!placement) return false;
  const decl = readSurfaceHeader(surface.id);
  const action = surfaceFrameActions(surfaceFramePolicyFor({ port, surface, placement, decl })).find(
    (candidate) => candidate.id === id,
  );
  if (!action?.enabled) return false;
  action.run();
  return true;
}

export function useSurfaceFrameHotkeys(port: LayoutPort): void {
  useEffect(() => {
    let armedUntil = 0;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const chordArmed = Date.now() < armedUntil;
      const wanted = frameActionForKey(event, chordArmed);
      if (wanted === null) {
        if (!["Control", "Meta", "Shift", "Alt"].includes(event.key)) armedUntil = 0;
        return;
      }
      const owner = workbenchShortcutOwner(event.target);
      if (owner === "terminal" || owner === "dialog") {
        armedUntil = 0;
        return;
      }
      if (wanted === "arm-chord") {
        // The palette's own capture-phase Ctrl+K toggle still runs (and
        // marks the key handled); the chord only waits for its second key.
        armedUntil = Date.now() + CHORD_MS;
        return;
      }
      if (event.defaultPrevented) return;
      armedUntil = 0;
      // Only an explicit second stroke belongs to the chord that opened the
      // palette. A standalone shortcut (including Ctrl+W) stays in the dialog.
      if (owner === "palette" && !(chordArmed && CHORD_KEYS[event.key.toLowerCase()] === wanted)) return;
      const run = () => {
        const ran = runFrameActionOnActiveSurface(port, wanted);
        if (ran && chordArmed && isOverlayKindOpen("command-palette")) closeOverlayKind("command-palette");
        return ran;
      };
      // Inside an editor (Vim's Ctrl+W, Find's keys) the editor sees the key
      // first; the frame acts only on a key the editor left alone.
      if (!chordArmed && afterEditorKeyHandled(event, () => void run())) return;
      if (!run()) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [port]);
}
