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
 * Returns true for surface kinds whose instances should be detachable by
 * default when no explicit `detachable` is carried on the SurfaceOpenInput.
 *
 * Parity with the former `surfaceSupportsNativeWindow` heuristic: a kind is
 * detachable only if it round-trips through its pane contribution id, so the
 * native window (`?window=pane&pane=<id>`) can faithfully reconstruct the
 * surface from its contribution alone. `extension` is excluded (its identity
 * rides in params, not the kind); `token-timeline` and `page` fail the
 * round-trip (both resolve back to a different kind — `events` / `chat` — not
 * themselves) and so are NOT detachable. Eligible kinds: chat, explorer,
 * context, shell, events, tool-detail, auxiliary, settings, picker.
 */
export function defaultDetachableForKind(kind: SurfaceKind): boolean {
  return (
    kind !== "extension" &&
    surfaceKindForContribution(paneContributionIdForSurfaceKind(kind)) === kind
  );
}
