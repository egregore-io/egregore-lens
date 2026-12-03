import { registerOverlay } from "./overlayRegistry";
import { CommandPalette } from "@/ui/workbench/chrome/CommandPalette";
import { SessionSearchOverlay } from "@/ui/workbench/chrome/SessionSearchOverlay";
import { CreateProjectModal } from "@/ui/features/projects/CreateProjectModal";
import { ReferenceOverlayModal } from "@/ui/features/references/chips/referenceOverlay";

let registered = false;
export function registerDefaultOverlays(): void {
  if (registered) return;
  registered = true;
  registerOverlay("command-palette", CommandPalette, { escape: true, backdrop: true });
  registerOverlay("session-search", SessionSearchOverlay, { escape: true, backdrop: true });
  registerOverlay("create-project", CreateProjectModal, { escape: true, backdrop: true });
  registerOverlay(
    "reference-overlay",
    ReferenceOverlayModal,
    { escape: true, backdrop: true },
    { bandClassName: "lens-refoverlay-layer" },
  );
}
registerDefaultOverlays();

/**
 * Reset the registered flag. Call in beforeEach (after __resetOverlayRegistryForTest)
 * so tests can drive registerDefaultOverlays() with a clean registry.
 * Not intended for production use.
 */
export function __resetDefaultOverlaysForTest(): void {
  registered = false;
}
