// Gate 2 round 1: with a ticket open in the right rail (1280), the left rail
// switched from the project's rail to the global Action Board rail. The rail
// model's own note says a right-rail panel keeps the main surface's rail; the
// slot resolver tries the focused surface first, and the Action Board's single
// rail follows every Action Board surface, the ticket tab included. Only a
// focused surface in the main region may now steer the rail.
import { describe, expect, it } from "vitest";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import { railFocusedSurface } from "./useProjectsRailModel";

const surface = (id: string, extensionId: string, extensionSurfaceId: string) =>
  ({ id, kind: "extension", title: id, extensionId, extensionSurfaceId, regionAffinity: "main" }) as unknown as SurfaceInstance;

const surfaces = {
  board: surface("board", "lens.projects-dashboard", "projects-dashboard"),
  ticket: surface("ticket", "lens.action-board", "action-board-task"),
};

describe("the surface the left rail follows", () => {
  it("ignores a focused right-rail panel (a ticket tab): the main surface keeps the rail", () => {
    expect(railFocusedSurface({ activeRegionId: "right", activeSurfaceId: "ticket", surfaces })).toBeNull();
    expect(railFocusedSurface({ activeRegionId: "bottom", activeSurfaceId: "ticket", surfaces })).toBeNull();
  });

  it("follows a focused surface in the main region", () => {
    expect(railFocusedSurface({ activeRegionId: "main", activeSurfaceId: "board", surfaces })).toBe(surfaces.board);
    expect(railFocusedSurface({ activeRegionId: "main", activeSurfaceId: "gone", surfaces })).toBeNull();
  });
});
