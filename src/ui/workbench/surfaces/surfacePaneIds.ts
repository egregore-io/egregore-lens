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

/**
 * Surface kinds whose pane component renders correctly inside a detached native
 * window TODAY, and may therefore be `detachable` by default.
 *
 * The native window (NativePaneWindow) mounts only the runtime/engine/window/
 * session providers — NOT the WorkbenchShell stack (NavigationProvider,
 * LayoutStoreProvider, LayoutMaxProvider, SettingsProvider). A surface whose
 * component reaches for those renders BLANK in a detached window:
 *   - chat → useNavigation (needs NavigationProvider)
 *   - context, settings → useSettings (needs SettingsProvider)
 *   - picker → useLayoutPort (needs LayoutStoreProvider)
 * so those are gated OUT of detach until the isolated detached-window provider
 * stack lands (fast-follow). The set below was verified LIVE (2026-06-23) by
 * loading each `?window=pane&pane=<id>` and confirming the surface mounts;
 * widen it (back toward the structurally-eligible 9) only after re-verifying.
 */
const NATIVE_WINDOW_RENDERABLE_KINDS: ReadonlySet<SurfaceKind> = new Set([
  "explorer",
  "shell",
  "events",
  "tool-detail",
  "auxiliary",
]);

/**
 * Returns true for surface kinds whose instances should be detachable by
 * default when no explicit `detachable` is carried on the SurfaceOpenInput.
 */
export function defaultDetachableForKind(kind: SurfaceKind): boolean {
  return NATIVE_WINDOW_RENDERABLE_KINDS.has(kind);
}
