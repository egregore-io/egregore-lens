// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider, type LensAnalyticsRuntime } from "@/runtime";
import { createFixtureAnalytics } from "@/ui/features/analytics/analyticsFixtures";
import { AgentBriefUse } from "./AgentBriefUse";
import type { NexusUi } from "./runtime";

vi.mock("./agentActivityStore", () => ({ useAgentActivityFact: () => ({ status: "ready", points: [] }) }));

afterEach(cleanup);

function show(analytics: LensAnalyticsRuntime | null, agentId: string | null = "a_drafter") {
  return render(
    <LensRuntimeProvider runtime={createTestRuntime({ analytics } as never)}>
      <AgentBriefUse ui={{} as NexusUi} agentId={agentId} remote={false} range="24h" accountName="Work" windows={[]} />
    </LensRuntimeProvider>,
  );
}
const reported = (options: Parameters<typeof createFixtureAnalytics>[0] = {}) => {
  const base = createFixtureAnalytics(options);
  return { ...base, agentUsage: vi.fn(base.agentUsage) };
};

it("shows what the agent used, from the use that Lens has of it", async () => {
  const analytics = reported();
  show(analytics);
  expect(await screen.findByRole("img", { name: "1.72M tokens" })).toBeTruthy();
  expect(analytics.agentUsage).toHaveBeenCalledWith(expect.objectContaining({ agentId: "a_drafter", window: "24h" }));
});

it("tells no use from use that nobody reports", async () => {
  show(reported({ empty: true }));
  await waitFor(() => expect(screen.getByText("Requests").nextElementSibling?.textContent).toBe("0"));
  cleanup();
  show(null);
  expect(screen.getByText("Use is not available right now.")).toBeTruthy();
});

it("asks for nothing without an agent", () => {
  const analytics = reported();
  show(analytics, null);
  expect(analytics.agentUsage).not.toHaveBeenCalled();
});
