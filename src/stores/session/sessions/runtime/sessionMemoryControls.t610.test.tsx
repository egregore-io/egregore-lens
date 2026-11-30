// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_AGENT_LANE_UPSERTED_FACT } from "@/lib/protocol";
import type { LensProjectionWindow } from "@/lib/types";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  addAguiComponent,
  clearAguiComponentsForSession,
  getAguiComponent,
  MAX_AGUI_COMPONENTS,
  pinAguiSession,
  resetAguiComponentsForTests,
  useAguiComponent,
} from "./aguiComponentStore";
import {
  ingestAgentLaneFact,
  MAX_AGENT_LANE_SESSIONS,
  removeAgentLanesForSession,
  resetAgentLanesForTests,
  useSessionAgentLanes,
} from "../../agentLanes";
import { PactViewportStore } from "../displayShape/pactViewportStore";

function AguiCardProbe({ messageId }: { messageId: string }) {
  const card = useAguiComponent(messageId);
  return <div data-testid="card">{card ? card.pact_id : "missing"}</div>;
}

function AgentLaneProbe({ sessionId }: { sessionId: string }) {
  const lanes = useSessionAgentLanes(sessionId);
  return <div data-testid="lane">{lanes["aux-1"]?.role ?? "missing"}</div>;
}

function makeWindow(rowId: string, seq: number, text: string): LensProjectionWindow {
  return {
    schema: "pact.stream.v1",
    session_id: "sess-gen",
    branch_id: "sess-gen",
    revision: seq,
    surface: "chat",
    direction: "before",
    head: { root_id: "root", revision: seq },
    anchor: {},
    rows: [
      {
        row_id: rowId,
        session_id: "sess-gen",
        seq,
        kind: "message",
        payload: { role: "assistant", content: text },
        created_at_ms: seq * 1000,
        updated_at_ms: seq * 1000,
      },
    ],
    cursors: {
      before: { row_id: rowId, seq },
      after: { row_id: rowId, seq },
    },
    has_before: false,
    has_after: false,
  };
}

describe("T-610 mounted-subscriber & generation-fence controls", () => {
  afterEach(() => {
    cleanup();
    resetAguiComponentsForTests();
    resetAgentLanesForTests();
  });

  it("protects mounted AG-UI cards from eviction by unrelated background session traffic", () => {
    addAguiComponent({ pact_id: "card-live", type: "demo" } as never, "sess-active");
    const view = render(<AguiCardProbe messageId="card-live" />);
    expect(screen.getByTestId("card").textContent).toBe("card-live");

    act(() => {
      for (let i = 0; i < MAX_AGUI_COMPONENTS + 50; i += 1) {
        addAguiComponent({ pact_id: `bg-${i}`, type: "demo" } as never, "sess-bg");
      }
    });

    expect(screen.getByTestId("card").textContent).toBe("card-live");
    expect(getAguiComponent("card-live")).toBeDefined();
    expect(getAguiComponent("bg-0")).toBeUndefined();

    // Once unmounted, the card becomes eligible for LRU eviction on subsequent traffic.
    view.unmount();
    addAguiComponent({ pact_id: "bg-after-unmount", type: "demo" } as never, "sess-bg");
    expect(getAguiComponent("card-live")).toBeUndefined();
  });

  it("protects mounted idle auxiliary agent lanes from background session LRU eviction", () => {
    ingestAgentLaneFact(SESSION_AGENT_LANE_UPSERTED_FACT, {
      session_id: "aux-mounted",
      agent_id: "aux-1",
      role: "reviewer",
      status: "idle",
    });
    const view = render(<AgentLaneProbe sessionId="aux-mounted" />);
    expect(screen.getByTestId("lane").textContent).toBe("reviewer");

    act(() => {
      for (let i = 0; i < MAX_AGENT_LANE_SESSIONS + 10; i += 1) {
        ingestAgentLaneFact(SESSION_AGENT_LANE_UPSERTED_FACT, {
          session_id: `bg-sess-${i}`,
          agent_id: `bg-agent-${i}`,
          role: "worker",
          status: "idle",
        });
      }
    });

    expect(screen.getByTestId("lane").textContent).toBe("reviewer");
    view.unmount();
  });

  it("never reuses PactViewportStore generations across evictSession + recreate", async () => {
    let resolveStale!: (value: LensProjectionWindow) => void;
    const getPactStream = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<LensProjectionWindow>((resolve) => {
            resolveStale = resolve;
          }),
      )
      .mockResolvedValueOnce(makeWindow("fresh-1", 2, "fresh response"));

    const base = createTestRuntime();
    const runtime = {
      ...base,
      sessions: {
        ...base.sessions,
        getPactStream,
      },
    };

    const store = new PactViewportStore(runtime);
    const identity = {
      sessionId: "sess-gen",
      mode: "activity_surface" as const,
      agentId: null,
    };

    const staleLoad = store.loadLatest(identity, true);
    store.evictSession("sess-gen");

    // Recreate the evicted entry and load fresh rows.
    await store.loadLatest(identity, true);
    expect(store.getSnapshot(identity).rows.map((r) => r.row_id)).toEqual(["fresh-1"]);

    // Delayed read from before eviction must NOT match the recreated entry's generation.
    resolveStale(makeWindow("stale-0", 1, "stale response"));
    await staleLoad;

    expect(store.getSnapshot(identity).rows.map((r) => r.row_id)).toEqual(["fresh-1"]);
  });

  it("completes confirmed session deletion for mounted AG-UI cards and agent lanes on last release even in a 1-entry store", () => {
    addAguiComponent({ pact_id: "card-del", type: "demo" } as never, "sess-del");
    const cardView = render(<AguiCardProbe messageId="card-del" />);
    expect(screen.getByTestId("card").textContent).toBe("card-del");

    // Confirmed deletion while mounted is deferred until last release, then removed unconditionally.
    // Late unversioned replays arriving before unmount must NOT cancel the pending delete.
    clearAguiComponentsForSession("sess-del");
    addAguiComponent({ pact_id: "card-del", type: "demo" } as never, "sess-del");
    cardView.unmount();
    expect(getAguiComponent("card-del")).toBeUndefined();

    ingestAgentLaneFact(SESSION_AGENT_LANE_UPSERTED_FACT, {
      session_id: "lane-del",
      agent_id: "aux-1",
      role: "reviewer",
      status: "idle",
    });
    const laneView = render(<AgentLaneProbe sessionId="lane-del" />);
    expect(screen.getByTestId("lane").textContent).toBe("reviewer");

    removeAgentLanesForSession("lane-del");
    ingestAgentLaneFact(SESSION_AGENT_LANE_UPSERTED_FACT, {
      session_id: "lane-del",
      agent_id: "aux-1",
      role: "reviewer",
      status: "running",
    });
    laneView.unmount();

    // Fresh mount must NOT see the deleted session's lane.
    const afterView = render(<AgentLaneProbe sessionId="lane-del" />);
    expect(screen.getByTestId("lane").textContent).toBe("missing");
    afterView.unmount();
  });

  it("protects offscreen virtualized AG-UI cards while their conversation is pinned open", () => {
    const unpin = pinAguiSession("sess-open");
    addAguiComponent({ pact_id: "card-offscreen", type: "demo" } as never, "sess-open");

    for (let i = 0; i < MAX_AGUI_COMPONENTS + 50; i += 1) {
      addAguiComponent({ pact_id: `bg-virt-${i}`, type: "demo" } as never, "sess-bg");
    }

    expect(getAguiComponent("card-offscreen")).toBeDefined();
    expect(getAguiComponent("bg-virt-0")).toBeUndefined();

    unpin();
    addAguiComponent({ pact_id: "bg-virt-after", type: "demo" } as never, "sess-bg");
    expect(getAguiComponent("card-offscreen")).toBeUndefined();
  });
});
