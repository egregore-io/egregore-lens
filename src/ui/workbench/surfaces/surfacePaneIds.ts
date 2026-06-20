import type { PaneKind, SurfaceKind } from "@/ui/workbench/protocol";

export const SURFACE_TO_PANE_KIND: Record<SurfaceKind, PaneKind> = {
  chat: "chat",
  explorer: "explorer",
  context: "context",
  shell: "shell",
  events: "events",
  "token-timeline": "events",
  "tool-detail": "tool-detail",
  auxiliary: "auxiliary",
  settings: "settings",
  extension: "extension",
  picker: "picker",
  page: "page",
};

export const SURFACE_TO_PANE_CONTRIBUTION: Record<SurfaceKind, string> = {
  chat: "chat",
  explorer: "explorer",
  context: "context_explorer",
  shell: "shell",
  events: "internal_notes",
  "token-timeline": "internal_notes",
  "tool-detail": "file_manager",
  auxiliary: "aux_lane",
  settings: "settings",
  extension: "extension",
  picker: "new_pane",
  // "page" is dynamic: the real contribution id rides in
  // surface.params.contributionId (see surfaceToPane). This entry is the
  // fallback when params are missing.
  page: "chat",
};

export function paneContributionIdForSurfaceKind(kind: SurfaceKind): string {
  return SURFACE_TO_PANE_CONTRIBUTION[kind];
}

/**
 * Whether a surface can be faithfully reopened as a native OS window. The native
 * window reconstructs SOLELY from `?pane=<contributionId>` (see NativePaneWindow),
 * resolving the kind back via `surfaceKindForContribution`, so a surface only
 * round-trips when `kind → contributionId → kind` is the identity:
 *   - `extension` surfaces map their kind 1:1 but lose
 *     `extensionId`/`extensionSurfaceId`/`params`, so reject them explicitly.
 *   - `page` surfaces carry a DYNAMIC id in `params.contributionId`; the kind-only
 *     map falls back to `chat`, which resolves back to `chat` ≠ `page` → rejected.
 *   - non-injective aliases like `token-timeline` share a contribution
 *     (`internal_notes`) with `events`; the inverse lookup returns `events`, so a
 *     token-timeline window would render an events surface → rejected.
 */
export function surfaceSupportsNativeWindow(kind: SurfaceKind): boolean {
  if (kind === "extension") return false;
  return surfaceKindForContribution(paneContributionIdForSurfaceKind(kind)) === kind;
}

/** Inverse lookup: the surface kind natively owned by a contribution, if any. */
export function surfaceKindForContribution(
  contributionId: string,
): SurfaceKind | null {
  for (const [kind, contribution] of Object.entries(
    SURFACE_TO_PANE_CONTRIBUTION,
  )) {
    if (kind === "page") continue;
    if (contribution === contributionId) return kind as SurfaceKind;
  }
  return null;
}
