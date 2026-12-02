import type { LayoutPort } from "@/ports";
import { surfaceIdsInTree, type SurfaceInstance } from "@/ui/workbench/protocol";

function isShellSurface(surface: SurfaceInstance | undefined): boolean {
  if (!surface) return false;
  return (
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
  const { surfaces, floating, regions } = layout.state;
  const existingFloat = floating.find((overlay) =>
    isShellSurface(surfaces[overlay.ref.surfaceId]),
  );
  if (existingFloat) {
    layout.focusFloatingSurface(existingFloat.id);
    return existingFloat.ref.surfaceId;
  }

  if (regions.right.mode === "open" && regions.right.tree) {
    const rightId = surfaceIdsInTree(regions.right.tree).find((id) =>
      isShellSurface(surfaces[id]),
    );
    if (rightId) {
      layout.focusSurface(rightId);
      return rightId;
    }
  }

  const trimmedCwd = options.cwd?.trim() || null;
  return layout.openFloatingSurface(
    {
      kind: "shell",
      title: options.title ?? "Shell",
      regionAffinity: "right",
      detachable: true,
      params: {
        contributionId: "shell",
        ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
      },
    },
    { width: 520, height: 340 },
  );
}
