import { describe, expect, it, vi } from "vitest";

vi.mock("@/runtime/lanes/laneChannel", () => ({ subscribeLane: vi.fn() }));

import { NEXUS_FLEET_LANES, NEXUS_TRANSCRIPTS_LANE, routeNexusLaneGap, routeRosterChanged, subscribeNexusLanes } from "./nexusLanes";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("Nexus plugin lanes", () => {
  it("feeds fleet lanes to onFleet, transcripts to onTranscript, gaps to onGap, and closes all", async () => {
    const handlers = new Map<string, (event: { payload: unknown }) => void>();
    const gaps = new Map<string, (reason: string) => void>();
    const close = vi.fn();
    const lanes = {
      subscribe: vi.fn(async (lane: string, onEvent: (event: { payload: unknown }) => void, options?: { onGap?: (r: string) => void }) => {
        handlers.set(lane, onEvent);
        gaps.set(lane, options!.onGap!);
        return { channelId: lane, ack: { ok: true }, close };
      }),
    };
    const onFleet = vi.fn();
    const onTranscript = vi.fn();
    const onGap = vi.fn();
    const stop = subscribeNexusLanes(lanes as never, { onFleet, onTranscript, onGap });
    await flush();
    expect(lanes.subscribe).toHaveBeenCalledTimes(4);
    expect(lanes.subscribe).toHaveBeenCalledWith(NEXUS_TRANSCRIPTS_LANE,
      expect.any(Function), expect.objectContaining({ foreground: true }));
    handlers.get("lens.nexus/agents")!({ payload: { topic: "sys.fleet.status" } });
    handlers.get("lens.nexus/messages")!({ payload: { kind: "message", thread: "general" } });
    handlers.get(NEXUS_TRANSCRIPTS_LANE)!({ payload: { op: "transcript_updated", session: "s1" } });
    gaps.get("lens.nexus/link")!("evicted");
    expect(onFleet.mock.calls.map((c) => c[0])).toEqual([{ topic: "sys.fleet.status" }, { kind: "message", thread: "general" }]);
    expect(onTranscript).toHaveBeenCalledWith({ op: "transcript_updated", session: "s1" });
    expect(onGap).toHaveBeenCalledWith("lens.nexus/link", "evicted");
    stop();
    expect(close).toHaveBeenCalledTimes(4);
    expect(NEXUS_FLEET_LANES).toHaveLength(3);
  });

  it("closes a subscription that resolves after stop and reports refusals", async () => {
    const close = vi.fn();
    let resolveLate: (value: unknown) => void = () => undefined;
    const lanes = {
      subscribe: vi.fn((lane: string) =>
        lane === "lens.nexus/agents"
          ? new Promise((resolve) => { resolveLate = resolve; })
          : Promise.resolve({ channelId: lane, ack: { ok: false, detail: "refused" }, close })),
    };
    const onError = vi.fn();
    const stop = subscribeNexusLanes(lanes as never, { onFleet: vi.fn(), onTranscript: vi.fn(), onGap: vi.fn(), onError });
    await flush();
    expect(onError).toHaveBeenCalledTimes(3);
    stop();
    resolveLate({ channelId: "late", ack: { ok: true }, close });
    await flush();
    expect(close).toHaveBeenCalled();
  });

  it("a transcripts gap re-reads the observed sessions' transcripts; other gaps refresh the fleet (mentor B1 N2)", () => {
    const refreshFleet = vi.fn();
    const resyncTranscripts = vi.fn();
    routeNexusLaneGap(NEXUS_TRANSCRIPTS_LANE, { refreshFleet, resyncTranscripts });
    expect(resyncTranscripts).toHaveBeenCalledTimes(1);
    expect(refreshFleet).not.toHaveBeenCalled();
    for (const lane of NEXUS_FLEET_LANES) routeNexusLaneGap(lane, { refreshFleet, resyncTranscripts });
    expect(refreshFleet).toHaveBeenCalledTimes(3);
    expect(resyncTranscripts).toHaveBeenCalledTimes(1);
  });
});

describe("roster change stream", () => {
  it("roster and runtime changes re-read the fleet; peer-link changes tell the links view", () => {
    const refreshFleet = vi.fn();
    const peerLinksChanged = vi.fn();
    expect(routeRosterChanged({ kind: "roster_changed", keys: ["runtimes"] }, { refreshFleet, peerLinksChanged })).toBe(true);
    expect([refreshFleet.mock.calls.length, peerLinksChanged.mock.calls.length]).toEqual([1, 0]);
    routeRosterChanged({ kind: "roster_changed", keys: ["peer-links"] }, { refreshFleet, peerLinksChanged });
    expect([refreshFleet.mock.calls.length, peerLinksChanged.mock.calls.length]).toEqual([1, 1]);
    expect(routeRosterChanged({ kind: "loops_changed" }, { refreshFleet, peerLinksChanged })).toBe(false);
  });

  it("tells the devices view when a phone asks or the way in changes, also after a gap", () => {
    const actions = { refreshFleet: vi.fn(), resyncTranscripts: vi.fn(), peerLinksChanged: vi.fn(), devicesChanged: vi.fn() };
    routeRosterChanged({ kind: "roster_changed", keys: ["devices"] }, actions);
    expect([actions.devicesChanged.mock.calls.length, actions.refreshFleet.mock.calls.length]).toEqual([1, 0]);
    routeRosterChanged({ kind: "roster_changed", keys: [], resync: true }, actions);
    routeNexusLaneGap("lens.nexus/agents", actions);
    routeNexusLaneGap("lens.nexus/messages", actions);
    expect(actions.devicesChanged).toHaveBeenCalledTimes(3);
  });

  it("a gap on the link lane also re-reads peer links", () => {
    const actions = { refreshFleet: vi.fn(), resyncTranscripts: vi.fn(), peerLinksChanged: vi.fn() };
    routeNexusLaneGap("lens.nexus/link", actions);
    routeNexusLaneGap("lens.nexus/agents", actions);
    expect(actions.peerLinksChanged).toHaveBeenCalledTimes(1);
    expect(actions.refreshFleet).toHaveBeenCalledTimes(2);
  });

  it("routes mcp-grants and mcp-tools keys to mcpHubChanged without refreshing the fleet roster", () => {
    const refreshFleet = vi.fn();
    const peerLinksChanged = vi.fn();
    const mcpHubChanged = vi.fn();
    expect(
      routeRosterChanged(
        { kind: "roster_changed", keys: ["mcp-grants"] },
        { refreshFleet, peerLinksChanged, mcpHubChanged },
      ),
    ).toBe(true);
    expect(refreshFleet).not.toHaveBeenCalled();
    expect(peerLinksChanged).not.toHaveBeenCalled();
    expect(mcpHubChanged).toHaveBeenCalledWith({ keys: ["mcp-grants"], resync: false });

    routeRosterChanged(
      { kind: "roster_changed", keys: ["mcp-tools"] },
      { refreshFleet, peerLinksChanged, mcpHubChanged },
    );
    expect(refreshFleet).not.toHaveBeenCalled();
    expect(mcpHubChanged).toHaveBeenCalledTimes(2);
  });
});
