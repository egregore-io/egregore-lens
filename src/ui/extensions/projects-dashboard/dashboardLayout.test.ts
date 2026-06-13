import { describe, expect, it } from "vitest";
import {
  HOME_LAYOUT,
  PROJECT_LAYOUT,
  dashboardLayoutPayload,
  moveDashboardWidget,
  moveDashboardWidgetTo,
  normalizeDashboardLayout,
  setDashboardWidgetHeight,
  toggleDashboardWidgetSpan,
} from "./dashboardLayout";

describe("Projects dashboard layout", () => {
  it("normalizes stored project layouts and fills missing defaults", () => {
    const layout = normalizeDashboardLayout(
      {
        schema: "lens.projects.dashboard-layout.v1",
        layout: [
          { widgetId: "fleet", span: "full", height: 999 },
          { widgetId: "actions", span: "narrow", height: 120 },
          { widgetId: "unknown", span: "full" },
          { widgetId: "fleet", span: "half" },
        ],
      },
      PROJECT_LAYOUT,
    );

    expect(layout.map((item) => item.widgetId)).toEqual([
      "fleet",
      "actions",
      "sessions",
      "fleetActivity",
      "activity",
    ]);
    expect(layout[0]).toMatchObject({ span: "full", height: 520 });
    expect(layout[1]).toMatchObject({ span: "half", height: 160 });
  });

  it("moves, reorders, toggles span, and clamps height", () => {
    const moved = moveDashboardWidget(HOME_LAYOUT, "projects", -1);
    expect(moved.map((item) => item.widgetId).slice(0, 2)).toEqual([
      "projects",
      "actions",
    ]);

    const reordered = moveDashboardWidgetTo(HOME_LAYOUT, "actions", "fleetActivity");
    expect(reordered.map((item) => item.widgetId)).toEqual([
      "projects",
      "fleet",
      "actions",
      "fleetActivity",
      "activity",
    ]);

    const full = toggleDashboardWidgetSpan(HOME_LAYOUT, "actions");
    expect(full[0].span).toBe("full");

    const resized = setDashboardWidgetHeight(HOME_LAYOUT, "actions", 700);
    expect(resized[0].height).toBe(520);
  });

  it("serializes a schema-tagged payload", () => {
    const payload = dashboardLayoutPayload([
      { widgetId: "actions", span: "full", height: 200 },
      { widgetId: "actions", span: "half", height: 240 },
      { widgetId: "projects", span: "half" },
    ]);

    expect(payload.schema).toBe("lens.projects.dashboard-layout.v1");
    expect(payload.layout).toEqual([
      { widgetId: "actions", span: "full", height: 200 },
      { widgetId: "projects", span: "half" },
    ]);
  });
});
