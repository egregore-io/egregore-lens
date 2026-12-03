import type { LayoutPort } from "@/ports";
import { surfaceIdsInTree, type SurfaceInstance } from "@/ui/workbench/protocol";
import { isLocalShellSurface, localShellOpenInput } from "@/ui/terminal/localShell";

function isShellSurface(surface: SurfaceInstance | undefined): boolean {
  if (!surface) return false;
  return (
    isLocalShellSurface(surface) ||
    surface.kind === "shell" ||
    surface.params?.contributionId === "shell"
  );
}

/** True when the user's own Shell is open in a floating window or docked in the right rail. */
export function isShellSurfaceOpen(layout: LayoutPort): boolean {
  const { surfaces, floating, regions } = layout.state;
  if (floating.some((overlay) => isShellSurface(surfaces[overlay.ref.surfaceId]))) {
    return true;
  }
  if (regions.right.mode === "open" && regions.right.tree) {
    return surfaceIdsInTree(regions.right.tree).some((id) => isShellSurface(surfaces[id]));
  }
  return false;
}

/**
 * v23 A-028 / A-029: open (or focus) the user's own local Shell as a modeless
 * floating window by default, distinct from attaching to an agent's terminal.
 */
export function openFloatingShell(
  layout: LayoutPort,
  options: { cwd?: string | null; title?: string } = {},
): string {
  const input = localShellOpenInput(options);
  const endpointId = input.terminalBinding?.endpoint.endpointId;
  const sameShell = (surface: SurfaceInstance | undefined) =>
    isLocalShellSurface(surface) &&
    surface?.terminalBinding?.endpoint.endpointId === endpointId;
  const { surfaces, floating, regions } = layout.state;
  const existingFloat = floating.find((overlay) => sameShell(surfaces[overlay.ref.surfaceId]));
  if (existingFloat) {
    layout.focusFloatingSurface(existingFloat.id);
    return existingFloat.ref.surfaceId;
  }

  if (regions.right.mode === "open" && regions.right.tree) {
    const rightId = surfaceIdsInTree(regions.right.tree).find((id) => sameShell(surfaces[id]));
    if (rightId) {
      layout.focusSurface(rightId);
      return rightId;
    }
  }

  // v23 B-115: open the floating Shell in the lower part of the pane above the
  // composer, clear of the pane header and its own trigger; still draggable.
  const vw = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800;
  const width = Math.min(520, Math.max(320, vw - 140));
  const height = Math.min(280, Math.max(190, Math.round(vh * 0.34)));
  const x = Math.max(84, Math.round((vw - width) / 2));
  const y = Math.max(96, vh - height - 210);
  // T-970: a real PTY running the user's login shell in the project folder,
  // rendered by the same TerminalPane as agent terminals.
  return layout.openFloatingSurface(input, { x, y, width, height });
}
