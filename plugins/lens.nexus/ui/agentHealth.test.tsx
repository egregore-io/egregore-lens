// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { createAgentHealthSource, healthKind } from "./agentHealth";
import type { NexusMember } from "./model";
import type { NexusUi } from "./runtime";

function member(name: string, presence: string, agent = "claude"): NexusMember {
  return { name, agentId: `a_${name}`, sessionId: `s_${name}`, agent, role: null, presence, currentWork: null } as NexusMember;
}

function fakeUi(members: NexusMember[], gatewayUrl = "http://gw") {
  let snapshot = { members, avatars: new Map(), status: { connected: true, configured: true, gatewayUrl } };
  const listeners = new Set<() => void>();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    },
    openConversation: vi.fn(),
  };
  const set = (next: NexusMember[], status?: Partial<typeof snapshot.status>) => {
    snapshot = { ...snapshot, members: next, status: { ...snapshot.status, ...status } };
    listeners.forEach((listener) => listener());
  };
  return { ui: ui as unknown as NexusUi & { openConversation: ReturnType<typeof vi.fn> }, set };
}

describe("agent health alerts (T-480 item 4)", () => {
  it("names setup and unreachable states, and never plain offline", () => {
    expect(healthKind("needs_setup")).toBe("setup");
    expect(healthKind("NEEDS_LOGIN")).toBe("setup");
    expect(healthKind("unreachable")).toBe("unreachable");
    expect(healthKind("offline")).toBeNull();
    expect(healthKind("online")).toBeNull();
    expect(healthKind(undefined)).toBeNull();
  });

  it("lists the agents that need the person and opens the agent's own lane", () => {
    const { ui } = fakeUi([member("neon", "unreachable", "agy"), member("Pliny", "needs_setup"), member("Nora", "offline"), member("Bob", "online")]);
    const source = createAgentHealthSource(ui);
    const alerts = source.getSnapshot();
    expect(alerts.map((alert) => [alert.agent.name, alert.kind])).toEqual([["neon", "unreachable"], ["Pliny", "setup"]]);
    expect(alerts[1]!.title).toBe("Pliny needs setup in its terminal");
    expect(alerts[0]!.runtimeLink).toEqual({ kind: expect.any(String), source: "http://gw", targetId: "a_neon" });
    alerts[1]!.open?.();
    expect(ui.openConversation).toHaveBeenCalledWith("session", "Pliny", { agentId: "a_Pliny", sessionId: "s_Pliny" });
    source.dispose();
  });

  it("keeps the first-seen time while the state lasts and clears when the agent recovers", () => {
    const { ui, set } = fakeUi([member("Pliny", "needs_setup")]);
    const source = createAgentHealthSource(ui);
    const listener = vi.fn();
    source.subscribe(listener);
    const since = source.getSnapshot()[0]!.sinceMs;
    set([member("Pliny", "needs_setup"), member("Bob", "online")]);
    expect(source.getSnapshot()[0]!.sinceMs).toBe(since);
    set([member("Pliny", "online")]);
    expect(source.getSnapshot()).toEqual([]);
    expect(listener).toHaveBeenCalled();
    source.dispose();
  });

  it("excludes internal egregore agents and avoids opening a lane when sessionId is missing", () => {
    const noSession = { ...member("Pliny", "needs_setup"), sessionId: " " };
    const { ui } = fakeUi([member("internal", "unreachable", "egregore"), noSession]);
    const source = createAgentHealthSource(ui);
    const alerts = source.getSnapshot();
    expect(alerts.map((alert) => alert.agent.name)).toEqual(["Pliny"]);
    alerts[0]!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();
    source.dispose();
  });

  it("refuses to open a retained alert after disconnecting or switching Gateways", () => {
    const { ui, set } = fakeUi([member("Pliny", "needs_setup")], "http://gw-one");
    const source = createAgentHealthSource(ui);
    const [stale] = source.getSnapshot();
    set([member("Pliny", "needs_setup")], { connected: false });
    stale!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();
    set([member("Pliny", "needs_setup")], { connected: true, gatewayUrl: "http://gw-two" });
    stale!.open?.();
    expect(ui.openConversation).not.toHaveBeenCalled();
    source.dispose();
  });
});
