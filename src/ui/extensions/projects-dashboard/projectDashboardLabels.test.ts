import { describe, expect, it } from "vitest";

import { homeDashboardTitle } from "./projectDashboardLabels";

describe("project dashboard labels", () => {
  it("uses a specific home dashboard title instead of time-of-day filler", () => {
    expect(homeDashboardTitle()).toBe("Project command center");
  });
});
