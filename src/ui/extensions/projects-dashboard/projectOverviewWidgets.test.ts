import { describe, expect, it } from "vitest";
import {
  isProjectOverviewWidgetId,
  PROJECT_OVERVIEW_WIDGETS,
  projectOverviewSlotWidgets,
} from "./projectOverviewWidgets";

describe("project Overview widgets", () => {
  it("lists every widget of the page once, in reading order (top, main, below, rail)", () => {
    expect(PROJECT_OVERVIEW_WIDGETS.map((widget) => [widget.id, widget.slot])).toEqual([
      ["stats", "top"],
      ["action-board", "main"],
      ["trackers", "below"],
      ["activity", "below"],
      ["needs-you", "rail"],
      ["agents", "rail"],
      ["repos", "rail"],
      ["metrics", "rail"],
    ]);
    expect(new Set(PROJECT_OVERVIEW_WIDGETS.map((widget) => widget.id)).size).toBe(PROJECT_OVERVIEW_WIDGETS.length);
    expect(projectOverviewSlotWidgets("rail").map((widget) => widget.title)).toEqual([
      "Open decisions",
      "Agents and channels",
      "Folders",
      "Metrics",
    ]);
  });

  it("knows its own ids only", () => {
    expect(isProjectOverviewWidgetId("repos")).toBe(true);
    for (const value of ["Repos", "calendar", "", null, 3, "__proto__"]) {
      expect(isProjectOverviewWidgetId(value)).toBe(false);
    }
  });
});
