// @vitest-environment jsdom
// SessionLaneList: rail lane rows drive the agent chat surface. Covers the
// click contract (open with sessionId + agentId params / focus existing) and
// lane-fact rendering from the agentLanes store.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SessionLaneList } from "./sessionTree";
import {
  ingestAgentLaneFact,
  resetAgentLanesForTests,
} from "@/stores/session/agentLanes";
import { SESSION_AGENT_LANE_UPSERTED_FACT } from "@/lib/protocol";

const layoutPort = {
  state: { surfaces: {} as Record<string, unknown> },
  openSurface: vi.fn(),
  focusSurface: vi.fn(),
};

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPort: () => layoutPort,
}));

afterEach(() => {
  cleanup();
  resetAgentLanesForTests();
  layoutPort.openSurface.mockClear();
  layoutPort.focusSurface.mockClear();
  layoutPort.state.surfaces = {};
});

function seedLanes() {
  ingestAgentLaneFact(SESSION_AGENT_LANE_UPSERTED_FACT, {
    session_id: "s1",
    agent_id: "main",
    role: "main",
    status: "ready",
    is_main: true,
  });
  ingestAgentLaneFact(SESSION_AGENT_LANE_UPSERTED_FACT, {
    session_id: "s1",
    agent_id: "pager",
    role: "auxiliary",
    status: "running",
    is_main: false,
    parent_agent_id: "main",
  });
}

describe("SessionLaneList", () => {
  it("renders nothing for sessions without lane facts", () => {
    const { container } = render(
      <SessionLaneList sessionId="unknown" onOpenSession={() => {}} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders main first with live status text", () => {
    seedLanes();
    render(<SessionLaneList sessionId="s1" onOpenSession={() => {}} />);
    const rows = screen.getAllByRole("button");
    expect(rows[0]?.textContent).toContain("main");
    expect(rows[1]?.textContent).toContain("pager");
    expect(rows[1]?.textContent).toContain("running");
  });

  it("opens the agent surface bound to the session and agent id", () => {
    seedLanes();
    render(<SessionLaneList sessionId="s1" onOpenSession={() => {}} />);
    fireEvent.click(screen.getByText("pager"));
    expect(layoutPort.openSurface).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "auxiliary",
        sessionId: "s1",
        params: { sessionId: "s1", agentId: "pager" },
      }),
    );
  });

  it("focuses an already-open lane surface instead of duplicating it", () => {
    seedLanes();
    layoutPort.state.surfaces = {
      "surface-1": {
        id: "surface-1",
        kind: "auxiliary",
        sessionId: "s1",
        params: { sessionId: "s1", agentId: "pager" },
      },
    };
    render(<SessionLaneList sessionId="s1" onOpenSession={() => {}} />);
    fireEvent.click(screen.getByText("pager"));
    expect(layoutPort.focusSurface).toHaveBeenCalledWith("surface-1");
    expect(layoutPort.openSurface).not.toHaveBeenCalled();
  });

  it("routes the main lane to onOpenSession", () => {
    seedLanes();
    const onOpen = vi.fn();
    render(<SessionLaneList sessionId="s1" onOpenSession={onOpen} />);
    fireEvent.click(screen.getByText("main"));
    expect(onOpen).toHaveBeenCalledWith("s1");
    expect(layoutPort.openSurface).not.toHaveBeenCalled();
  });
});
