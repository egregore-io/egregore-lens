// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { OverviewWidgetFrame } from "./OverviewWidgetFrame";

it("exposes the shared panel and counted header for a collapsed widget without losing its controls", () => {
  render(<OverviewWidgetFrame widgetId="trackers" title="Trackers" emptyMessage="No trackers"
    controls={<button>Remove widget</button>} />);
  const frame = screen.getByRole("region", { name: "Trackers" });
  expect(frame.classList.contains("lens-panel-surface")).toBe(true);
  expect(within(frame).getByRole("heading", { name: "Trackers" }).closest(".lens-section-header-count")).toBeTruthy();
  expect(within(frame).getByRole("img", { name: "No trackers" }).textContent).toContain("0");
  expect(within(frame).getByRole("button", { name: "Remove widget" })).toBeTruthy();
});
