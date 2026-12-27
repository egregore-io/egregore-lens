// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createAgentHealthSource, healthKind, memberHealthKind, openAgentHealthLane } from "./agentHealth";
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
  it("names setup and unreachable states, suppresses remote unreachable, and never alerts plain offline", () => {
    expect(healthKind("needs_setup")).toBe("setup");
    expect(healthKind("NEEDS_LOGIN")).toBe("setup");
    expect(healthKind("needs_setup", { remote: true })).toBe("setup");
    expect(healthKind("unreachable")).toBe("unreachable");
    expect(healthKind("unreachable", { remote: false })).toBe("unreachable");
    expect(healthKind("unreachable", { remote: true })).toBeNull();
    expect(healthKind("not_responding", { remote: true })).toBeNull();
    expect(healthKind("offline")).toBeNull();
    expect(healthKind("online")).toBeNull();
    expect(healthKind(undefined)).toBeNull();
  });

  it("excludes remote unreachable agents from health alerts while keeping remote sign-in and local unreachable alerts", () => {
    const remoteUnreachable: NexusMember = {
      ...member("worker", "unreachable"),
      name: "worker@other-computer",
      node: "other-computer",
      remote: true,
    };
    const remoteSignIn: NexusMember = {
      ...member("builder", "needs_setup"),
      name: "builder@build-host",
      node: "build-host",
      remote: true,
    };
    const localUnreachable = member("operator-helper", "unreachable");

    expect(memberHealthKind(remoteUnreachable)).toBeNull();
    expect(memberHealthKind(remoteSignIn)).toBe("setup");
    expect(memberHealthKind(localUnreachable)).toBe("unreachable");

    const { ui } = fakeUi([remoteUnreachable, remoteSignIn, localUnreachable]);
    expect(openAgentHealthLane(ui, remoteUnreachable)).toBe(false);

    const source = createAgentHealthSource(ui);
    const alerts = source.getSnapshot();
    expect(alerts.map((alert) => [alert.agent.name, alert.kind])).toEqual([
      ["builder@build-host", "setup"],
      ["operator-helper", "unreachable"],
    ]);
    source.dispose();
  });

  it("lists the agents that need the person and opens the agent's own lane", () => {
    const { ui } = fakeUi([member("maintainer", "unreachable", "agy"), member("Archivist", "needs_setup"), member("Navigator", "offline"), member("Implementer", "online")]);
    const source = createAgentHealthSource(ui);
    const alerts = source.getSnapshot();
    expect(alerts.map((alert) => [alert.agent.name, alert.kind])).toEqual([["maintainer", "unreachable"], ["Archivist", "setup"]]);
    expect(alerts[1]!.title).toBe("Archivist needs setup in its terminal");
    expect(alerts[0]!.runtimeLink).toEqual({ kind: expect.any(String), source: "http://gw", targetId: "a_maintainer" });
    alerts[1]!.open?.();
    expect(ui.openConversation).toHaveBeenCalledWith("session", "Archivist", { agentId: "a_Archivist", sessionId: "s_Archivist" });
    source.dispose();
  });

  it("opens the peer health alert on the exact peer, never a same-ID local lane", () => {
    const local = member("sender", "unreachable");
    const peer = { ...member("sender", "needs_setup"), name: "sender@box2", node: "box2", remote: true };
    const { ui } = fakeUi([local, peer]);
    const source = createAgentHealthSource(ui);
    const alerts = source.getSnapshot();
    alerts.find((alert) => alert.agent.name === "sender@box2")?.open?.();
    expect(ui.openConversation).toHaveBeenCalledExactlyOnceWith("dm", "sender@box2", {
      agentId: "a_sender", sessionId: "s_sender", node: "box2",
    });
    ui.openConversation.mockClear();
    alerts.find((alert) => alert.agent.name === "sender")?.open?.();
    expect(ui.openConversation).toHaveBeenCalledExactlyOnceWith("session", "sender", {
      agentId: "a_sender", sessionId: "s_sender",
    });
    expect(new Set(alerts.map((alert) => alert.key)).size).toBe(2);
    source.dispose();
  });

  it("refuses ambiguous same-namespace health rows and tracks sessionId updates", () => {
    const peerA = { ...member("sender", "needs_setup"), name: "sender@box2", node: "box2", remote: true };
    const peerDup = { ...peerA, name: "sender-copy@box2" };
    const { ui, set } = fakeUi([peerA, peerDup]);
    const source = createAgentHealthSource(ui);
    source.getSnapshot()[0]?.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();

    set([{ ...peerA, sessionId: "s_sender_1" }]);
    const first = source.getSnapshot()[0]!;
    set([{ ...peerA, sessionId: "s_sender_2" }]);
    const second = source.getSnapshot()[0]!;
    first.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();
    second.open?.();
    expect(ui.openConversation).toHaveBeenCalledExactlyOnceWith("dm", "sender@box2", {
      agentId: "a_sender", sessionId: "s_sender_2", node: "box2",
    });
    source.dispose();
  });

  it("keeps the first-seen time while the state lasts and clears when the agent recovers", () => {
    const { ui, set } = fakeUi([member("Archivist", "needs_setup")]);
    const source = createAgentHealthSource(ui);
    const listener = vi.fn();
    source.subscribe(listener);
    const since = source.getSnapshot()[0]!.sinceMs;
    set([member("Archivist", "needs_setup"), member("Implementer", "online")]);
    expect(source.getSnapshot()[0]!.sinceMs).toBe(since);
    set([member("Archivist", "online")]);
    expect(source.getSnapshot()).toEqual([]);
    expect(listener).toHaveBeenCalled();
    source.dispose();
  });

  it("excludes internal egregore agents and omits open when sessionId is missing", () => {
    const noSession = { ...member("Archivist", "needs_setup"), sessionId: " " };
    const { ui } = fakeUi([member("internal", "unreachable", "egregore"), noSession]);
    const source = createAgentHealthSource(ui);
    const alerts = source.getSnapshot();
    expect(alerts.map((alert) => alert.agent.name)).toEqual(["Archivist"]);
    expect(alerts[0]!.open).toBeUndefined();
    source.dispose();
  });

  it("refuses to open a retained alert after disconnecting, switching Gateways, or recovering", () => {
    const { ui, set } = fakeUi([member("Archivist", "needs_setup")], "http://gw-one", { sourceEpoch: 1, rosterEpoch: 1 });
    const source = createAgentHealthSource(ui);
    const [stale] = source.getSnapshot();
    // Replacement viewer announced before its roster finishes: clears alerts immediately and blocks retained open.
    ui.store.replacingPublishedAuthority = true;
    set([member("Archivist", "needs_setup")], undefined, { sourceEpoch: 2, rosterEpoch: null });
    expect(source.getSnapshot()).toEqual([]);
    stale!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();

    // New roster arrives on same epoch with recovered member: retained open still refuses.
    ui.store.replacingPublishedAuthority = false;
    set([member("Archivist", "online")], { connected: true, gatewayUrl: "http://gw-one" }, { sourceEpoch: 2, rosterEpoch: 2 });
    stale!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();

    // Same epoch recovery check from a fresh alert.
    set([member("Archivist", "needs_setup")], { connected: true, gatewayUrl: "http://gw-one" }, { sourceEpoch: 2, rosterEpoch: 2 });
    const [live] = source.getSnapshot();
    set([member("Archivist", "online")], { connected: true, gatewayUrl: "http://gw-one" }, { sourceEpoch: 2, rosterEpoch: 2 });
    live!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();

    set([member("Archivist", "needs_setup")], { connected: false });
    stale!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();
    set([member("Archivist", "needs_setup")], { connected: true, gatewayUrl: "http://gw-two" });
    stale!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();
    source.dispose();
  });

  it("publishes open availability changes when the same unhealthy member gains or loses a session lane", () => {
    const noSession = { ...member("Archivist", "needs_setup"), sessionId: "" };
    const { ui, set } = fakeUi([noSession], "http://gw");
    const source = createAgentHealthSource(ui);
    const listener = vi.fn();
    source.subscribe(listener);

    expect(source.getSnapshot()[0]!.open).toBeUndefined();

    // Gains exact sessionId while still unhealthy -> listener notified, open appears.
    set([member("Archivist", "needs_setup")]);
    expect(listener).toHaveBeenCalledTimes(1);
    const withOpen = source.getSnapshot()[0]!;
    expect(withOpen.open).toBeTypeOf("function");
    withOpen.open!();
    expect(ui.openConversation).toHaveBeenCalledExactlyOnceWith("session", "Archivist", {
      agentId: "a_Archivist",
      sessionId: "s_Archivist",
    });

    // Loses sessionId while still unhealthy -> listener notified, open removed, retained open is a safe no-op.
    ui.openConversation.mockClear();
    set([{ ...member("Archivist", "needs_setup"), sessionId: " " }]);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(source.getSnapshot()[0]!.open).toBeUndefined();
    withOpen.open!();
    expect(ui.openConversation).not.toHaveBeenCalled();
    source.dispose();
  });
});
