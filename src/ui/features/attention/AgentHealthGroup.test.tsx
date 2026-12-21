// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentHealthAlert } from "@/ports/attention";
import { registerAgentHealthSource, useAgentHealthAlerts } from "@/stores/attention";
import { AgentHealthGroup } from "./WaitingAgentRequests";

const alert = (over: Partial<AgentHealthAlert> = {}): AgentHealthAlert => ({
  key: "health:gw:a_navigator:unreachable",
  kind: "unreachable",
  title: "navigator is running but not taking input",
  agent: { name: "navigator", harnessLabel: "Antigravity" },
  sinceMs: Date.now() - 5 * 60_000,
  ...over,
});

function Live() {
  return <AgentHealthGroup alerts={useAgentHealthAlerts()} />;
}

describe("Agent health group", () => {
  afterEach(cleanup);

  it("draws nothing with no alerts", () => {
    render(<AgentHealthGroup alerts={[]} />);
    expect(screen.queryByTestId("agent-health-group")).toBeNull();
  });

  it("lists each alert with its wait, omits Open when unavailable, and opens the agent lane", () => {
    const open = vi.fn();
    render(<AgentHealthGroup alerts={[alert({ open }), alert({ key: "k2", kind: "setup", title: "Planner needs setup in its terminal", agent: { name: "Planner", harnessLabel: "Claude" } })]} />);
    const group = within(screen.getByRole("region", { name: "Agent health" }));
    expect(group.getByText("navigator is running but not taking input")).toBeTruthy();
    expect(group.getAllByText("5m")).toHaveLength(2);
    expect(group.getByRole("img", { name: "Needs setup or sign-in" })).toBeTruthy();
    const openButtons = group.getAllByRole("button", { name: "Open" });
    expect(openButtons).toHaveLength(1);
    expect(openButtons[0]!.getAttribute("title")).toBe("Open navigator’s lane");
    fireEvent.click(openButtons[0]!);
    expect(open).toHaveBeenCalledOnce();
  });

  it("follows a bound source and drops its alerts when it unbinds", () => {
    let rows: readonly AgentHealthAlert[] = [alert()];
    const listeners = new Set<() => void>();
    const unbind = registerAgentHealthSource({
      getSnapshot: () => rows,
      subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    });
    render(<Live />);
    expect(screen.getByText("navigator is running but not taking input")).toBeTruthy();
    rows = [];
    act(() => listeners.forEach((listener) => listener()));
    expect(screen.queryByTestId("agent-health-group")).toBeNull();
    rows = [alert()];
    act(() => listeners.forEach((listener) => listener()));
    expect(screen.getByTestId("agent-health-group")).toBeTruthy();
    act(() => unbind());
    expect(screen.queryByTestId("agent-health-group")).toBeNull();
  });
});
