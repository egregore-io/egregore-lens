// @vitest-environment jsdom
// T-1817: the phone switcher's one order comes from the Gateway's DM times
// (cross-device), never-talked agents go last A–Z, service identities are
// hidden, presence never moves a row, and the phone's own list is used only
// when the read fails.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { PhoneAgentSwitcher, switcherOrder } from "./components/PhoneAgentSwitcher";
import { recordPhoneRecentAgent, resetPhoneRecentAgentsForTest } from "./phoneRecentAgents";
import { isServiceMember, resetSwitcherRecencyForTest, switcherRanking } from "./switcherRecency";
import type { NexusMember } from "./model";
import type { NexusUi } from "./runtime";

const GW = "http://127.0.0.1:4197";

function agent(name: string, extra: Partial<NexusMember> = {}): NexusMember {
  return {
    name, agentId: `a_${name}`, sessionId: `s_${name}`, agent: "claude", role: null,
    presence: "online", currentWork: null, ...extra,
  };
}

const ROSTER: NexusMember[] = [
  agent("vector", { presence: "busy" }),
  agent("Orbit", { presence: "busy" }),
  agent("kernel", { presence: "offline" }),
  agent("runner"),
  agent("triage", { presence: "offline" }),
  agent("Timber"),
  agent("nimbus", { presence: "busy" }),
  agent("Bravo"),
  agent("atlas@alpha", { node: "alpha", remote: true, remoteName: "atlas" }),
  // Services: harness `other` (nexus register --agent other) and a script identity.
  agent("build-queue", { agent: "other" }),
  agent("box-outbox", { agent: "other", presence: "busy" }),
  agent("nightly-sync", { agent: "", kind: "app", tier: "system" }),
];

// Talked to on the desktop, newest first: triage, kernel, atlas@alpha, Timber, runner, vector.
const DM_TIMES: Record<string, number> = {
  triage: 6_000, kernel: 5_000, "atlas@alpha": 4_000, Timber: 3_000, runner: 2_000, vector: 1_000,
  "build-queue": 9_000,
};

function makeUi(invoke: ((verb: string, args: Record<string, unknown>) => unknown) | null, members = ROSTER) {
  const snapshot = {
    members, threads: [], runtimes: [], avatars: {}, errors: {},
    status: { connected: true, gatewayUrl: GW }, sourceEpoch: 0, rosterEpoch: 0, gatewayOffline: false,
  };
  const spy = invoke ? vi.fn(invoke) : null;
  const ui = {
    ctx: { backend: spy ? { invoke: spy } : {} },
    store: { getSnapshot: () => snapshot, subscribe: () => () => {}, phoneRosterPreviewGateway: null },
    unread: { subscribe: () => () => {}, getVersion: () => 0, track: vi.fn(() => () => {}), mark: () => null },
    openAgentSession: vi.fn(),
  } as unknown as NexusUi;
  return { ui, invoke: spy };
}

const CURRENT_AGENT = { name: "Orbit", agentId: "a_Orbit", sessionId: "s_Orbit" };

function sections(container: HTMLElement) {
  return [...container.querySelectorAll(".lens-agent-switcher-section")].map(node => node.textContent);
}
function names(container: HTMLElement) {
  return [...container.querySelectorAll(".lens-agent-switcher-name")].map(node => node.textContent);
}
function answering(times: Record<string, number>) {
  return (verb: string, args: Record<string, unknown>) => {
    expect(verb).toBe("dm_recency");
    const asked = args.names as string[];
    return Promise.resolve({ gatewayUrl: GW, times: Object.fromEntries(asked.filter(n => n in times).map(n => [n, times[n]])) });
  };
}

beforeEach(() => {
  window.localStorage.clear();
  resetPhoneRecentAgentsForTest();
  resetSwitcherRecencyForTest();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("service identities", () => {
  it("hides harness-other services and system-tier script identities", () => {
    expect(isServiceMember(agent("build-queue", { agent: "other" }))).toBe(true);
    expect(isServiceMember(agent("x", { agent: "", tier: "system" }))).toBe(true);
    expect(isServiceMember(agent("x", { agent: "", kind: "app" }))).toBe(true);
    expect(isServiceMember(agent("vector"))).toBe(false);
    expect(isServiceMember(agent("hermes", { agent: "hermes" }))).toBe(false);
    const listed = switcherOrder(ROSTER).map(member => member.name);
    expect(listed).not.toContain("build-queue");
    expect(listed).not.toContain("box-outbox");
    expect(listed).not.toContain("nightly-sync");
    expect(listed).toHaveLength(9);
  });
});

describe("ranking", () => {
  const base = switcherOrder(ROSTER);

  it("orders by the newest DM, then never-talked agents in the rail's A–Z", () => {
    const { list, recent } = switcherRanking(base, new Map(Object.entries(DM_TIMES)));
    expect(list.map(member => member.name)).toEqual([
      "triage", "kernel", "atlas@alpha", "Timber", "runner", "vector",
      "Bravo", "nimbus", "Orbit",
    ]);
    expect(recent).toBe(5);
  });

  it("ignores presence: the same times give the same order whoever is online", () => {
    const times = new Map(Object.entries(DM_TIMES));
    const flipped = switcherOrder(ROSTER.map(member => ({
      ...member, presence: member.presence === "offline" ? "busy" : "offline",
    })));
    expect(switcherRanking(flipped, times).list.map(member => member.name))
      .toEqual(switcherRanking(base, times).list.map(member => member.name));
  });

  it("counts only talked-to agents as Recent", () => {
    expect(switcherRanking(base, new Map([["Timber", 1], ["Bravo", 2]])).recent).toBe(2);
    expect(switcherRanking(base, new Map()).recent).toBe(0);
  });
});

describe("PhoneAgentSwitcher", () => {
  it("draws Recent as the top five DM'd agents and All agents continuing the same order", async () => {
    const { ui, invoke } = makeUi(answering(DM_TIMES));
    const view = render(<PhoneAgentSwitcher ui={ui} current={CURRENT_AGENT} close={vi.fn()} settings={vi.fn()} />);
    const list = view.container.querySelector<HTMLElement>(".lens-agent-switcher-list")!;
    await waitFor(() => expect(list.dataset.recency).toBe("ready"));
    expect(sections(view.container)).toEqual(["Recent", "All agents4"]);
    expect(names(view.container)).toEqual([
      "triage", "kernel", "atlas@alpha", "Timber", "runner",
      "vector", "Bravo", "nimbus", "Orbit",
    ]);
    // One read for the whole roster, services never asked about.
    expect(invoke).toHaveBeenCalledTimes(1);
    const args = invoke!.mock.calls[0]![1] as { names: string[]; expectedGatewayUrl: string };
    expect(args.expectedGatewayUrl).toBe(GW);
    expect(args.names).not.toContain("build-queue");
    expect(args.names).toHaveLength(9);
  });

  it("falls back to this phone's list when the Gateway read fails", async () => {
    for (const name of ["nimbus", "Timber", "vector"]) recordPhoneRecentAgent(GW, { name, agentId: `a_${name}` });
    const { ui } = makeUi(() => Promise.reject(new Error("history not served")));
    const view = render(<PhoneAgentSwitcher ui={ui} current={CURRENT_AGENT} close={vi.fn()} settings={vi.fn()} />);
    const list = view.container.querySelector<HTMLElement>(".lens-agent-switcher-list")!;
    await waitFor(() => expect(list.dataset.recency).toBe("failed"));
    expect(sections(view.container)).toEqual(["Recent", "All agents5"]);
    expect(names(view.container)).toEqual([
      "Orbit", "vector", "Timber", "nimbus",
      "Bravo", "kernel", "runner", "triage", "atlas@alpha",
    ]);
  });

  it("keeps the Gateway's last answer when a later read fails", async () => {
    const first = makeUi(answering(DM_TIMES));
    const view = render(<PhoneAgentSwitcher ui={first.ui} current={CURRENT_AGENT} close={vi.fn()} settings={vi.fn()} />);
    await waitFor(() => expect(view.container.querySelector<HTMLElement>(".lens-agent-switcher-list")!.dataset.recency).toBe("ready"));
    cleanup();
    const second = first;
    second.invoke!.mockRejectedValueOnce(new Error("down"));
    Object.assign(second.ui.store.getSnapshot(), { conversationRevisions: { "dm:vector": 1 } });
    const again = render(<PhoneAgentSwitcher ui={second.ui} current={CURRENT_AGENT} close={vi.fn()} settings={vi.fn()} />);
    await waitFor(() => expect(second.invoke).toHaveBeenCalledTimes(2));
    expect(names(again.container).slice(0, 5)).toEqual(["triage", "kernel", "atlas@alpha", "Timber", "runner"]);
  });
});

it("reads a large roster in one call", async () => {
  const members = Array.from({ length: 65 }, (_, j) => agent("person" + String(j).padStart(2, "0")));
  const { ui, invoke } = makeUi(answering({ person64: 1000, person01: 300 }), members);
  const view = render(<PhoneAgentSwitcher ui={ui} current={CURRENT_AGENT} close={vi.fn()} settings={vi.fn()} />);
  await waitFor(() => expect(names(view.container).slice(0, 2)).toEqual(["person64", "person01"]));
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("reuses a warm result until a DM arrives, then updates the order", async () => {
  const {ui, invoke} = makeUi(answering(DM_TIMES));
  const sheet = () => <PhoneAgentSwitcher ui={ui} current={CURRENT_AGENT} close={vi.fn()} settings={vi.fn()} />;
  const first = render(sheet());
  await waitFor(() => expect(names(first.container)[0]).toBe("triage"));
  first.unmount();
  const second = render(sheet());
  expect(names(second.container)[0]).toBe("triage");
  expect(invoke).toHaveBeenCalledTimes(1);
  invoke!.mockResolvedValueOnce({times: {...DM_TIMES, Bob: 9999999}});
  Object.assign(ui.store.getSnapshot(), { conversationRevisions: { "dm:Bravo": 1 } });
  second.rerender(sheet());
  await waitFor(() => expect(names(second.container)[0]).toBe("Bravo"));
  expect(invoke).toHaveBeenCalledTimes(2);
});
