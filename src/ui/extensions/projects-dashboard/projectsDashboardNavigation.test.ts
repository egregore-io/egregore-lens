// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  publishProjectsDashboardPlace,
  projectsDashboardViewRef,
  resetProjectsDashboardPlaceForTests,
  useProjectsDashboardPlace,
} from "./projectsDashboardNavigation";

afterEach(resetProjectsDashboardPlaceForTests);

describe("projects dashboard navigation refs", () => {
  it("routes project tiles through the canonical projects-dashboard view ref", () => {
    expect(projectsDashboardViewRef("p1")).toEqual({
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      params: { projectId: "p1" },
    });
  });

  it("routes home through the same canonical surface with empty params", () => {
    expect(projectsDashboardViewRef("")).toEqual({
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      params: {},
    });
  });

  // C-015: the project bar's rows name a Control Center place directly.
  it("targets Overview as the default view (no sub-view) and other places by sub-view", () => {
    expect(projectsDashboardViewRef("p1", { tab: "overview", page: null })).toEqual(projectsDashboardViewRef("p1"));
    expect(projectsDashboardViewRef("p1", { tab: "nerve-center", page: { kind: "plans", slug: "launch" } })).toMatchObject({
      params: { projectId: "p1" },
      subView: { tab: "nerve-center", page: "plans:launch" },
    });
    expect(projectsDashboardViewRef("p1", { tab: "nerve-center", page: null })).toMatchObject({ subView: { tab: "nerve-center" } });
    // No project: Projects Center has no places.
    expect(projectsDashboardViewRef(null, { tab: "nerve-center", page: null })).not.toHaveProperty("subView");
  });

  it("reports the published place of the showing project, and nothing when it is not showing", () => {
    const { result, rerender } = renderHook(
      ({ id, showing }: { id: string; showing: boolean }) => useProjectsDashboardPlace(id, showing),
      { initialProps: { id: "p1", showing: true } },
    );
    expect(result.current).toEqual({ tab: "overview", page: null });
    act(() => publishProjectsDashboardPlace("p1", { tab: "action-board", page: null }));
    expect(result.current).toEqual({ tab: "action-board", page: null });
    rerender({ id: "p1", showing: false });
    expect(result.current).toBeNull();
  });
});
