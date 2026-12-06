import type { PaneKind, SurfaceKind } from "@/ui/workbench/protocol";
import { extensionPaneContributionId } from "@/ui/workbench/protocol/paneContributions";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { BROWSER_SURFACE_ID } from "@/ui/features/browser/browserSurface";
import { MOCKUPS_SURFACE_ID } from "@/ui/features/mockups/mockupsSurface";

export const SURFACE_TO_PANE_KIND: Record<SurfaceKind, PaneKind> = {
  chat: "chat",
  files: "files",
  browser: "browser",
  mockups: "mockups",
  context: "context",
  shell: "shell",
  terminal: "terminal",
  logs: "logs",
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
  files: FILES_SURFACE_ID,
  browser: BROWSER_SURFACE_ID,
  mockups: MOCKUPS_SURFACE_ID,
  context: "context_explorer",
  shell: "shell",
  terminal: "terminal",
  logs: "logs",
  events: "internal_notes",
  "token-timeline": "internal_notes",
  "tool-detail": FILES_SURFACE_ID,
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
 * Returns true for surface kinds whose instances should be detachable by
 * default when no explicit `detachable` is carried on the SurfaceOpenInput.
 *
 * A kind is detachable iff it round-trips through its pane contribution id, so
 * the native window (`?window=pane&pane=<id>`) reconstructs the surface from its
 * contribution alone. `extension` is excluded (identity rides in params, not the
 * kind); `token-timeline` and `page` fail the round-trip (both resolve back to a
 * different kind — `events` / `chat`).
 *
 * The detached window now mounts the full (isolated, non-persisting) WorkbenchShell
 * provider stack — Layout / LayoutMax / Settings / Navigation — see
 * NativePaneWindow, so EVERY structurally-eligible kind (chat included) renders.
 * The earlier temporary "renders today" gate (5 side-pane kinds) is gone.
 */
export function defaultDetachableForKind(kind: SurfaceKind): boolean {
  return (
    kind !== "extension" &&
    surfaceKindForContribution(paneContributionIdForSurfaceKind(kind)) === kind
  );
}

type SurfacePaneIdentity = {
  kind: SurfaceKind;
  extensionId?: string;
  extensionSurfaceId?: string;
};

/**
 * The pane contribution id a native window needs to reconstruct THIS surface.
 * Extension surfaces round-trip through their own contribution
 * (`extension:<extensionId>:<surfaceId>`) — the kind-level map's generic
 * "extension" entry cannot capture their identity.
 */
export function paneContributionIdForSurface(
  surface: SurfacePaneIdentity,
): string {
  if (
    surface.kind === "extension" &&
    surface.extensionId &&
    surface.extensionSurfaceId
  ) {
    return extensionPaneContributionId(
      surface.extensionId,
      surface.extensionSurfaceId,
    );
  }
  return paneContributionIdForSurfaceKind(surface.kind);
}

/**
 * Surface-aware detachability: like defaultDetachableForKind, but extension
 * surfaces ARE detachable when they carry their (extensionId,
 * extensionSurfaceId) identity — the native window reconstructs them from
 * their own pane contribution. Only anonymous extension surfaces stay pinned.
 */
export function defaultDetachableForSurface(
  surface: SurfacePaneIdentity,
): boolean {
  if (surface.kind === "extension") {
    return Boolean(surface.extensionId && surface.extensionSurfaceId);
  }
  return defaultDetachableForKind(surface.kind);
}
