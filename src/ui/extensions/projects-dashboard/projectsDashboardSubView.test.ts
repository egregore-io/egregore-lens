import { describe, expect, it } from "vitest";
import { dashboardPlaceFromSubView, dashboardSubView } from "./projectsDashboardSubView";

describe("Control Center sub-view (C-005)", () => {
  it("has no sub-view for Overview, so the default view keeps the plain history key", () => {
    expect(dashboardSubView({ tab: "overview", page: null })).toBeNull();
  });

  it("round-trips a tab and a Nerve Center page", () => {
    const place = { tab: "nerve-center" as const, page: { kind: "plans" as const, slug: "f2-lens" } };
    expect(dashboardSubView(place)).toEqual({ tab: "nerve-center", page: "plans:f2-lens" });
    expect(dashboardPlaceFromSubView(dashboardSubView(place))).toEqual(place);
    expect(dashboardPlaceFromSubView({ tab: "integration:lens.nexus:nexus" })).toEqual({ tab: "integration:lens.nexus:nexus", page: null });
  });

  it("finds the guides again, and a section of the project's own with the same name", () => {
    for (const section of ["knowledge-base", "knowledge-base/", "knowledge-base/lens/themes/create-a-theme"]) {
      const place = { tab: "nerve-center" as const, page: null, section };
      expect(dashboardPlaceFromSubView(dashboardSubView(place))).toEqual(place);
    }
  });

  it("round-trips the open Nerve Center section, with or without a page (C-018)", () => {
    const landing = { tab: "nerve-center" as const, page: null, section: "briefs" };
    expect(dashboardSubView(landing)).toEqual({ tab: "nerve-center", section: "briefs" });
    expect(dashboardPlaceFromSubView(dashboardSubView(landing))).toEqual(landing);
    const page = { tab: "nerve-center" as const, page: { kind: "docs" as const, slug: "close" }, section: "specs" };
    expect(dashboardPlaceFromSubView(dashboardSubView(page))).toEqual(page);
    expect(dashboardSubView({ tab: "nerve-center", page: null, section: null })).toEqual({ tab: "nerve-center" });
    expect(dashboardPlaceFromSubView({ tab: "threads", section: "briefs" })).toEqual({ tab: "threads", page: null });
  });

  it("falls back to Overview for an unknown tab and drops a page outside the Nerve Center", () => {
    expect(dashboardPlaceFromSubView({ tab: "metrics" })).toEqual({ tab: "overview", page: null });
    expect(dashboardPlaceFromSubView({ tab: "threads", page: "plans:x" })).toEqual({ tab: "threads", page: null });
    expect(dashboardPlaceFromSubView({ tab: "nerve-center", page: "bogus:x" })).toEqual({ tab: "nerve-center", page: null });
    expect(dashboardPlaceFromSubView(null)).toEqual({ tab: "overview", page: null });
  });
});

it("round-trips a ticket and discussion only on the Action Board route", () => {
  const place = { tab: "action-board", page: null, taskId: "a1", threadId: "t1" } as const;
  expect(dashboardPlaceFromSubView(dashboardSubView(place))).toEqual(place);
  expect(dashboardPlaceFromSubView({ tab: "threads", taskId: "a1" })).toEqual({ tab: "threads", page: null });
  expect(dashboardPlaceFromSubView({ tab: "action-board", threadId: "t1" })).toEqual({ tab: "action-board", page: null });
});
