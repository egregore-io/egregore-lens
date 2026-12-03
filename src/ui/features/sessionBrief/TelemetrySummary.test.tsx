// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TelemetrySummary } from "./TelemetrySummary";
import type { SessionBriefTelemetry } from "./telemetryContract";

afterEach(cleanup);
const row = (): SessionBriefTelemetry["rows"][number] => ({
  id: "context", label: "Context", status: "observed", capability: "supported",
  summary: "75% remaining · native", freshness: "snapshot", observedAt: "1970-01-01T00:00:00.031Z",
  details: [{ label: "Used", value: "250 tokens · estimated · native/context-estimator" }],
});

describe("TelemetrySummary", () => {
  it("renders a named context meter without inventing one for unavailable data", () => {
    const telemetry = { rows: [{ ...row(), meter: { value: 75, max: 100, label: "Remaining context" } }] };
    const view = render(<TelemetrySummary telemetry={telemetry} />);
    const meter = screen.getByRole("meter", { name: "Remaining context" });
    expect(meter.getAttribute("aria-valuenow")).toBe("75");
    expect(meter.getAttribute("aria-valuemax")).toBe("100");
    view.rerender(<TelemetrySummary telemetry={{ rows: [{ ...telemetry.rows[0]!, status: "unknown" }] }} />);
    expect(screen.queryByRole("meter")).toBeNull();
  });
  it("renders compact native summaries and expandable KPI drawers with provenance", () => {
    render(<TelemetrySummary telemetry={{ rows: [row()] }} />);
    expect(screen.getByText("75% remaining · native")).toBeTruthy();
    expect(screen.getByText("Snapshot")).toBeTruthy();
    const tile = screen.getByTestId("telemetry-context");
    expect(tile.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(tile);
    expect(tile.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("telemetry-drawer-context")).toBeTruthy();
    expect(screen.getByText("250 tokens · estimated · native/context-estimator")).toBeTruthy();
    expect(screen.getByText("1970-01-01T00:00:00.031Z")).toBeTruthy();
  });
  it("does not render a misleading summary for unsupported or invalid observations", () => {
    render(<TelemetrySummary telemetry={{ rows: [
      { ...row(), status: "unknown", capability: "unsupported", summary: "0 tokens" },
      { ...row(), id: "usage", label: "Usage", status: "invalid", summary: "0 tokens" },
    ] }} />);
    expect(screen.getByText("Unsupported")).toBeTruthy();
    expect(screen.getByText("Invalid report")).toBeTruthy();
    expect(screen.queryByText("0 tokens")).toBeNull();
  });
  it.each(["stale", "disconnected", "awaitingSnapshot"] as const)("labels %s without claiming live", (freshness) => {
    render(<TelemetrySummary telemetry={{ rows: [{ ...row(), freshness }] }} />);
    expect(screen.getByTestId("telemetry-context").getAttribute("data-freshness")).toBe(freshness);
    expect(screen.queryByText("Live")).toBeNull();
  });
  it("preserves reported overages and zero instead of clamping", () => {
    render(<TelemetrySummary telemetry={{ rows: [{ ...row(), summary: "150% used · 0 remaining" }] }} />);
    expect(screen.getByText("150% used · 0 remaining")).toBeTruthy();
  });
});
