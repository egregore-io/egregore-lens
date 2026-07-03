import type { SurfaceInstance } from "@/ui/workbench/protocol";

/**
 * Derive the label shown by the titlebar's center chip.
 *
 * The chip must reflect WHERE the user is, not a stale session label:
 * - No active surface, or a chat surface -> the active session title
 *   (falling back to "New conversation").
 * - Any other surface (extension surfaces like Action Board / Projects,
 *   logs, explorer, ...) -> that surface's own title, so a stale session
 *   label never leaks onto non-chat surfaces.
 */
export function titleBarChipLabel(
  activeSurface: SurfaceInstance | null,
  sessionTitle: string | null,
): string {
  const session = sessionTitle?.trim();
  if (!activeSurface || activeSurface.kind === "chat") {
    return session || "New conversation";
  }
  const surfaceTitle = activeSurface.title?.trim();
  if (surfaceTitle) {
    return surfaceTitle;
  }
  return prettySurfaceKind(activeSurface.kind);
}

function prettySurfaceKind(kind: SurfaceInstance["kind"]): string {
  const special: Partial<Record<SurfaceInstance["kind"], string>> = {
    "token-timeline": "Token Timeline",
    "tool-detail": "Tool Detail",
  };
  if (special[kind]) {
    return special[kind]!;
  }
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}
