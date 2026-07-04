export const RAIL_STANDARD_BAND_ORDER = [
  "primary-nav",
  "pinned-surfaces",
  "extensions-group",
  "app-pages-group",
  "inline-extension-sections",
  "running-sessions",
  "pinned-sessions",
  "projects",
  "sessions",
  "settings-foot",
] as const;

export type RailBandKind = (typeof RAIL_STANDARD_BAND_ORDER)[number];

export type RailBand =
  | { kind: "primary-nav" }
  | { kind: "pinned-surfaces"; surfaceIds: string[] }
  | { kind: "extensions-group"; surfaceIds: string[] }
  | { kind: "app-pages-group" }
  | { kind: "inline-extension-sections"; sectionIds: string[] }
  | { kind: "running-sessions" }
  | { kind: "pinned-sessions" }
  | { kind: "projects" }
  | { kind: "sessions" }
  | { kind: "settings-foot" };

export type RailComposition =
  | { mode: "standard"; bands: RailBand[] }
  | { mode: "takeover"; slot: string }
  | { mode: "project-scope"; projectId: string };

export type BuildRailCompositionInput = {
  activeProjectId?: string | null;
  activeRailSlotId?: string | null;
  inlineSectionIds: readonly string[];
  pinnedSurfaceIds: readonly string[];
  surfaceIds: readonly string[];
};

export function buildRailComposition({
  activeProjectId = null,
  activeRailSlotId = null,
  inlineSectionIds,
  pinnedSurfaceIds,
  surfaceIds,
}: BuildRailCompositionInput): RailComposition {
  if (activeRailSlotId) {
    return { mode: "takeover", slot: activeRailSlotId };
  }
  if (activeProjectId) {
    return { mode: "project-scope", projectId: activeProjectId };
  }

  const pinned = new Set(pinnedSurfaceIds);
  const pinnedSurfaceIdsInOrder = surfaceIds.filter((id) => pinned.has(id));
  const groupedSurfaceIds = surfaceIds.filter((id) => !pinned.has(id));

  return {
    mode: "standard",
    bands: [
      { kind: "primary-nav" },
      { kind: "pinned-surfaces", surfaceIds: pinnedSurfaceIdsInOrder },
      { kind: "extensions-group", surfaceIds: groupedSurfaceIds },
      { kind: "app-pages-group" },
      {
        kind: "inline-extension-sections",
        sectionIds: [...inlineSectionIds],
      },
      { kind: "running-sessions" },
      { kind: "pinned-sessions" },
      { kind: "projects" },
      { kind: "sessions" },
      { kind: "settings-foot" },
    ],
  };
}
