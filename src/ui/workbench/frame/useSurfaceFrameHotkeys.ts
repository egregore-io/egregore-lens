/**
 * The frame's keyboard shortcuts, registered from the same action list the
 * buttons and menus use (SURFACE_FRAME_SHORTCUTS), for the focused pane:
 *
 *   Ctrl+K Ctrl+M expand · Ctrl+\ split right · Ctrl+Shift+\ split down
 *   Ctrl+K Ctrl+T move to center · Ctrl+K Ctrl+F pop out
 *   Ctrl+K Ctrl+L copy link · Ctrl+W close
 *
 * Where panes do not split, the two split keys are left alone.
 *
 * Ctrl+K alone still toggles the command palette; a chord key pressed within
 * 1.5 s closes the palette again and runs the frame action instead.
 */
import { useEffect } from "react";
import type { LayoutPort } from "@/ports";
import { paneSplittingEnabled } from "@/lib/buildFeatures";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { paneTabStripAt } from "@/ui/design/patterns/navigation/tabShortcuts";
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
  l: "copy-link",
};

/** The action a key event asks for (pure; `chordArmed` after a Ctrl+K). */
export function frameActionForKey(
  event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey">,
  chordArmed: boolean,
  splitting = paneSplittingEnabled,
): SurfaceFrameActionId | "arm-chord" | null {
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  if (chordArmed && mod && !event.shiftKey && !event.altKey && CHORD_KEYS[key]) return CHORD_KEYS[key]!;
  if (!mod || event.altKey) return null;
  if (key === "k" && !event.shiftKey) return "arm-chord";
  if (event.code === "Backslash" || key === "\\" || key === "|") {
    if (!splitting) return null;
    return event.shiftKey ? "split-down" : "split-right";
  }
  if (key === "w" && !event.shiftKey) return "close";
  return null;
}

/** Header seats and menu portals name their frame even outside its tile.
 * An unrelated menu keeps its keyboard focus without targeting a pane. */
function shortcutSurfaceId(target: EventTarget | null, activeSurfaceId: string): string | undefined {
  const element = target instanceof Element ? target : document.activeElement;
  const owner = element?.closest<HTMLElement>("[data-frame-shortcut-owner], [role=menu]");
  return owner ? owner.dataset.frameShortcutOwner : activeSurfaceId;
}

export function runSurfaceFrameAction(
  port: LayoutPort,
  id: SurfaceFrameActionId,
  surfaceId = port.state.activeSurfaceId,
): boolean {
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
  const phone = usePhoneLayout();
  useEffect(() => {
    if (phone) return;
    let armedUntil = 0;
    let chordSurfaceId = port.state.activeSurfaceId;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const chordArmed = Date.now() < armedUntil;
      const wanted = frameActionForKey(event, chordArmed);
      if (wanted === null) {
        if (!["Control", "Meta", "Shift", "Alt"].includes(event.key)) armedUntil = 0;
        return;
      }
      const owner = workbenchShortcutOwner(event.target);
      const tabStrip = wanted === "close" && paneTabStripAt(event.target);
      if (tabStrip) {
        armedUntil = 0;
        // The strip handles its own tabs on bubble. During portal focus
        // transfer the event can still target a strip behind a modal.
        const behindDialog = (owner === "dialog" || owner === "palette")
          && !tabStrip.closest('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]');
        const fixedTabs = owner !== "terminal" && !tabStrip.hasAttribute("data-pane-tab-strip");
        if (behindDialog || fixedTabs) {
          event.preventDefault();
        }
        return;
      }
      if (owner === "terminal" || owner === "dialog") {
        armedUntil = 0;
        return;
      }
      const focusedSurfaceId = shortcutSurfaceId(
        event.target,
        port.state.maximized?.surfaceId ?? port.state.activeSurfaceId,
      );
      if (!focusedSurfaceId) {
        armedUntil = 0;
        return;
      }
      if (wanted === "arm-chord") {
        // The palette's own capture-phase Ctrl+K toggle still runs (and
        // marks the key handled); the chord only waits for its second key.
        armedUntil = Date.now() + CHORD_MS;
        chordSurfaceId = focusedSurfaceId;
        return;
      }
      if (event.defaultPrevented) return;
      armedUntil = 0;
      // Only an explicit second stroke belongs to the chord that opened the
      // palette. A standalone shortcut (including Ctrl+W) stays in the dialog.
      const chordAction = chordArmed && CHORD_KEYS[event.key.toLowerCase()] === wanted;
      if (owner === "palette" && !chordAction) return;
      // The palette owns focus on the second stroke. Keep the frame that
      // received Ctrl+K even when the user reached it solely by keyboard.
      const surfaceId = chordAction ? chordSurfaceId : focusedSurfaceId;
      const handle = () => {
        // Closing a tab can move focus to the body before the held W repeats.
        if (wanted === "close" && event.repeat) return true;
        const ran = runSurfaceFrameAction(port, wanted, surfaceId);
        if (ran && chordArmed && isOverlayKindOpen("command-palette")) closeOverlayKind("command-palette");
        return ran;
      };
      // Inside an editor (Vim's Ctrl+W, Find's keys) the editor sees the key
      // first; the frame acts only on a key the editor left alone.
      if (!chordArmed && afterEditorKeyHandled(event, () => void handle())) return;
      if (!handle()) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [phone, port]);
}
