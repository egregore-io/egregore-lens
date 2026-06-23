import { describe, expect, it } from "vitest";
import { Blocks } from "lucide-react";
import { partitionRailSurfaces } from "./railSurfacePartition";
import type { ProjectRailSurfaceEntry } from "./projectRailSlots";

function surface(id: string): ProjectRailSurfaceEntry {
  return {
    Icon: Blocks,
    id,
    label: id,
    ownerId: "demo",
    ownerKind: "extension",
    surfaceId: id,
  };
}

describe("partitionRailSurfaces", () => {
  it("routes pinned surfaces to primary and the rest to the group", () => {
    const surfaces = [surface("a"), surface("b"), surface("c")];
    const pinned = new Set(["b"]);
    const { pinnedSurfaces, groupedSurfaces } = partitionRailSurfaces(
      surfaces,
      (id) => pinned.has(id),
    );
    expect(pinnedSurfaces.map((s) => s.id)).toEqual(["b"]);
    expect(groupedSurfaces.map((s) => s.id)).toEqual(["a", "c"]);
  });

  it("keeps all surfaces grouped when nothing is pinned", () => {
    const surfaces = [surface("a"), surface("b")];
    const { pinnedSurfaces, groupedSurfaces } = partitionRailSurfaces(
      surfaces,
      () => false,
    );
    expect(pinnedSurfaces).toEqual([]);
    expect(groupedSurfaces.map((s) => s.id)).toEqual(["a", "b"]);
  });
});
