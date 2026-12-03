// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createAgentHealthSource, healthKind } from "./agentHealth";
import type { NexusMember } from "./model";
import type { NexusUi } from "./runtime";

function member(name: string, presence: string, agent = "claude"): NexusMember {
  return { name, agentId: `a_${name}`, sessionId: `s_${name}`, agent, role: null, presence, currentWork: null } as NexusMember;
}

function fakeUi(members: NexusMember[], gatewayUrl = "http://gw", initialExtra: Record<string, unknown> = {}) {
  let snapshot: Record<string, unknown> = {
    members,
    avatars: new Map(),
    status: { connected: true, configured: true, gatewayUrl },
    ...initialExtra,
  };
  const listeners = new Set<() => void>();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      replacingPublishedAuthority: false,
      subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    },
    openConversation: vi.fn(),
  };
  const set = (
    next: NexusMember[],
    status?: Partial<{ connected: boolean; configured: boolean; gatewayUrl: string }>,
    extra?: Record<string, unknown>,
  ) => {
    snapshot = {
      ...snapshot,
      members: next,
      status: { ...(snapshot.status as Record<string, unknown>), ...status },
      ...extra,
    };
    listeners.forEach((listener) => listener());
  };
  return {
    ui: ui as unknown as NexusUi & { openConversation: ReturnType<typeof vi.fn>; store: { replacingPublishedAuthority: boolean } },
    set,
  };
}

describe("agent health alerts", () => {
  it("names setup and unreachable states, and never plain offline", () => {
    expect(healthKind("needs_setup")).toBe("setup");
    expect(healthKind("NEEDS_LOGIN")).toBe("setup");
    expect(healthKind("unreachable")).toBe("unreachable");
    expect(healthKind("offline")).toBeNull();
    expect(healthKind("online")).toBeNull();
    expect(healthKind(undefined)).toBeNull();
  });

  it("lists the agents that need the person and opens the agent's own lane", () => {
    const { ui } = fakeUi([member("nimbus", "unreachable", "agy"), member("Plank", "needs_setup"), member("North", "offline"), member("Bravo", "online")]);
    const source = createAgentHealthSource(ui);
    const alerts = source.getSnapshot();
    expect(alerts.map((alert) => [alert.agent.name, alert.kind])).toEqual([["nimbus", "unreachable"], ["Plank", "setup"]]);
    expect(alerts[1]!.title).toBe("Plank needs setup in its terminal");
    expect(alerts[0]!.runtimeLink).toEqual({ kind: expect.any(String), source: "http://gw", targetId: "a_nimbus" });
    alerts[1]!.open?.();
    expect(ui.openConversation).toHaveBeenCalledWith("session", "Plank", { agentId: "a_Plank", sessionId: "s_Plank" });
    source.dispose();
  });

  it("opens the peer health alert on the exact peer, never a same-ID local lane", () => {
    const local = member("alpha", "unreachable");
    const peer = { ...local, name: "alpha@box2", node: "box2", remote: true };
    const { ui } = fakeUi([local, peer]);
    const source = createAgentHealthSource(ui);
    const alerts = source.getSnapshot();
    alerts.find((alert) => alert.agent.name === "alpha@box2")?.open?.();
    expect(ui.openConversation).toHaveBeenCalledExactlyOnceWith("dm", "alpha@box2", {
      agentId: "a_alpha", sessionId: "s_alpha", node: "box2",
    });
    ui.openConversation.mockClear();
    alerts.find((alert) => alert.agent.name === "alpha")?.open?.();
    expect(ui.openConversation).toHaveBeenCalledExactlyOnceWith("session", "alpha", {
      agentId: "a_alpha", sessionId: "s_alpha",
    });
    expect(new Set(alerts.map((alert) => alert.key)).size).toBe(2);
    source.dispose();
  });

  it("refuses ambiguous same-namespace health rows and tracks sessionId updates", () => {
    const peerA = { ...member("alpha", "unreachable"), name: "alpha@box2", node: "box2", remote: true };
    const peerDup = { ...peerA, name: "alpha-copy@box2" };
    const { ui, set } = fakeUi([peerA, peerDup]);
    const source = createAgentHealthSource(ui);
    source.getSnapshot()[0]?.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();

    set([{ ...peerA, sessionId: "s_alpha_1" }]);
    const first = source.getSnapshot()[0]!;
    set([{ ...peerA, sessionId: "s_alpha_2" }]);
    const second = source.getSnapshot()[0]!;
    first.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();
    second.open?.();
    expect(ui.openConversation).toHaveBeenCalledExactlyOnceWith("dm", "alpha@box2", {
      agentId: "a_alpha", sessionId: "s_alpha_2", node: "box2",
    });
    source.dispose();
  });

  it("keeps the first-seen time while the state lasts and clears when the agent recovers", () => {
    const { ui, set } = fakeUi([member("Plank", "needs_setup")]);
    const source = createAgentHealthSource(ui);
    const listener = vi.fn();
    source.subscribe(listener);
    const since = source.getSnapshot()[0]!.sinceMs;
    set([member("Plank", "needs_setup"), member("Bravo", "online")]);
    expect(source.getSnapshot()[0]!.sinceMs).toBe(since);
    set([member("Plank", "online")]);
    expect(source.getSnapshot()).toEqual([]);
    expect(listener).toHaveBeenCalled();
    source.dispose();
  });

  it("excludes internal egregore agents and omits open when sessionId is missing", () => {
    const noSession = { ...member("Plank", "needs_setup"), sessionId: " " };
    const { ui } = fakeUi([member("internal", "unreachable", "egregore"), noSession]);
    const source = createAgentHealthSource(ui);
    const alerts = source.getSnapshot();
    expect(alerts.map((alert) => alert.agent.name)).toEqual(["Plank"]);
    expect(alerts[0]!.open).toBeUndefined();
    source.dispose();
  });

  it("refuses to open a retained alert after disconnecting, switching Gateways, or recovering", () => {
    const { ui, set } = fakeUi([member("Plank", "needs_setup")], "http://gw-one", { sourceEpoch: 1, rosterEpoch: 1 });
    const source = createAgentHealthSource(ui);
    const [stale] = source.getSnapshot();
    // Replacement viewer announced before its roster finishes: clears alerts immediately and blocks retained open.
    ui.store.replacingPublishedAuthority = true;
    set([member("Plank", "needs_setup")], undefined, { sourceEpoch: 2, rosterEpoch: null });
    expect(source.getSnapshot()).toEqual([]);
    stale!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();

    // New roster arrives on same epoch with recovered member: retained open still refuses.
    ui.store.replacingPublishedAuthority = false;
    set([member("Plank", "online")], { connected: true, gatewayUrl: "http://gw-one" }, { sourceEpoch: 2, rosterEpoch: 2 });
    stale!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();

    // Same epoch recovery check from a fresh alert.
    set([member("Plank", "needs_setup")], { connected: true, gatewayUrl: "http://gw-one" }, { sourceEpoch: 2, rosterEpoch: 2 });
    const [live] = source.getSnapshot();
    set([member("Plank", "online")], { connected: true, gatewayUrl: "http://gw-one" }, { sourceEpoch: 2, rosterEpoch: 2 });
    live!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();

    set([member("Plank", "needs_setup")], { connected: false });
    stale!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();
    set([member("Plank", "needs_setup")], { connected: true, gatewayUrl: "http://gw-two" });
    stale!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();
    source.dispose();
  });

  it("publishes open availability changes when the same unhealthy member gains or loses a session lane", () => {
    const noSession = { ...member("Plank", "needs_setup"), sessionId: "" };
    const { ui, set } = fakeUi([noSession], "http://gw");
    const source = createAgentHealthSource(ui);
    const listener = vi.fn();
    source.subscribe(listener);

    expect(source.getSnapshot()[0]!.open).toBeUndefined();

    // Gains exact sessionId while still unhealthy -> listener notified, open appears.
    set([member("Plank", "needs_setup")]);
    expect(listener).toHaveBeenCalledTimes(1);
    const withOpen = source.getSnapshot()[0]!;
    expect(withOpen.open).toBeTypeOf("function");
    withOpen.open!();
    expect(ui.openConversation).toHaveBeenCalledExactlyOnceWith("session", "Plank", {
      agentId: "a_Plank",
      sessionId: "s_Plank",
    });

    // Loses sessionId while still unhealthy -> listener notified, open removed, retained open is a safe no-op.
    ui.openConversation.mockClear();
    set([{ ...member("Plank", "needs_setup"), sessionId: " " }]);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(source.getSnapshot()[0]!.open).toBeUndefined();
    withOpen.open!();
    expect(ui.openConversation).not.toHaveBeenCalled();
    source.dispose();
  });
});
