// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentActivity } from "./AgentActivityBars";
import type { NexusUi } from "../runtime";

afterEach(cleanup);

const points = Array.from({ length: 42 }, (_, i) => ({
  start: new Date(Date.UTC(2026, 11, 15, 0) + i * 3600_000).toISOString(),
  count: i === 40 ? 8 : i % 4,
}));
const uiWith = (result: unknown) =>
  ({ ctx: { backend: { invoke: vi.fn(async () => result) } } }) as unknown as NexusUi;

describe("AgentActivity", () => {
  it("draws 42 bars scaled to the busiest hour from agent_activity_history", async () => {
    const ui = uiWith({ available: true, agentId: "a_designer", bucket: "1h", end: points[41].start, points });
    render(<AgentActivity ui={ui} agentId="a_designer" testId="bars" fallback={<p>Activity history is not available yet</p>} />);
    const bars = await screen.findByTestId("bars");
    expect(ui.ctx.backend.invoke).toHaveBeenCalledWith("agent_activity_history", { agentId: "a_designer", buckets: 42, bucket: "1h" });
    const marks = bars.querySelectorAll("i");
    expect(marks).toHaveLength(42);
    expect((marks[40] as HTMLElement).style.height).toBe("100%");
    expect((marks[0] as HTMLElement).style.height).toBe("0%");
    expect((marks[3] as HTMLElement).style.height).toBe("37.5%");
    expect(bars.getAttribute("aria-label")).toContain("in the last 42 hours");
  });

  it("keeps the not-available state when the Gateway has no reading", async () => {
    const ui = uiWith({ available: false });
    render(<AgentActivity ui={ui} agentId="a_designer" testId="bars" fallback={<p>Activity history is not available yet</p>} />);
    await waitFor(() => expect(ui.ctx.backend.invoke).toHaveBeenCalled());
    expect(screen.getByText("Activity history is not available yet")).toBeTruthy();
    expect(screen.queryByTestId("bars")).toBeNull();
  });
});
