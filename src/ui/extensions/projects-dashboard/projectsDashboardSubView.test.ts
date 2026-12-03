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

  it("falls back to Overview for an unknown tab and drops a page outside the Nerve Center", () => {
    expect(dashboardPlaceFromSubView({ tab: "metrics" })).toEqual({ tab: "overview", page: null });
    expect(dashboardPlaceFromSubView({ tab: "threads", page: "plans:x" })).toEqual({ tab: "threads", page: null });
    expect(dashboardPlaceFromSubView({ tab: "nerve-center", page: "bogus:x" })).toEqual({ tab: "nerve-center", page: null });
    expect(dashboardPlaceFromSubView(null)).toEqual({ tab: "overview", page: null });
  });
});
