// @vitest-environment jsdom
// the phone agent switcher's list, its recent source and switching.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { PhoneAgentSwitcher, switcherOrder, switcherRecent, switcherRowLine } from "./components/PhoneAgentSwitcher";
import {
  PHONE_RECENT_AGENTS_KEY,
  PHONE_RECENT_KEPT,
  readPhoneRecentAgents,
  recordPhoneRecentAgent,
  resetPhoneRecentAgentsForTest,
} from "./phoneRecentAgents";
import { agentAttentionEndpoint, reportLaneAttention } from "./laneAttention";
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
  agent("verifier", { presence: "busy", currentWork: "Running the composer tests" }),
  agent("Observer", { presence: "busy" }),
  agent("keeper", { presence: "offline" }),
  agent("runner"),
  agent("tracker"),
  agent("Tester"),
  agent("maintainer", { presence: "busy" }),
  agent("Builder"),
  agent("publisher@studio", { node: "studio", remote: true, remoteName: "publisher" }),
  agent("reviewer@laptop", { node: "laptop", remote: true, remoteName: "reviewer", presence: "unreachable" }),
  agent("assessor@alpha", { node: "alpha", remote: true, remoteName: "assessor" }),
];

function makeUi(members = ROSTER, marks: Record<string, { kind: "count"; count: number } | { kind: "dot" }> = {}) {
  const snapshot = {
    members, threads: [], runtimes: [], avatars: {}, errors: {},
    status: { connected: true, gatewayUrl: GW }, sourceEpoch: 0, rosterEpoch: 0, gatewayOffline: false,
  };
  const openAgentSession = vi.fn();
  const ui = {
    store: { getSnapshot: () => snapshot, subscribe: () => () => {}, phoneRosterPreviewGateway: null },
    unread: {
      subscribe: () => () => {}, getVersion: () => 0, track: vi.fn(() => () => {}),
      mark: (_gw: string, conversation: { agentId: string }) => marks[conversation.agentId] ?? null,
    },
    openAgentSession,
  } as unknown as NexusUi;
  return { ui, openAgentSession };
}

const SWITCHER_AGENT = { name: "Observer", agentId: "a_Observer", sessionId: "s_Observer" };

beforeEach(() => {
  window.localStorage.clear();
  resetPhoneRecentAgentsForTest();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("recent agents (on this device)", () => {
  it("keeps the newest first, moves a revisit to the front, and keeps 20", () => {
    for (let i = 0; i < 25; i++) recordPhoneRecentAgent(GW, { name: `n${i}`, agentId: `a_${i}` });
    recordPhoneRecentAgent(GW, { name: "n10", agentId: "a_10" });
    const list = readPhoneRecentAgents(GW);
    expect(list).toHaveLength(PHONE_RECENT_KEPT);
    expect(list.slice(0, 3)).toEqual(["a_10", "a_24", "a_23"]);
    expect(list.filter(key => key === "a_10")).toHaveLength(1);
    expect(JSON.parse(window.localStorage.getItem(PHONE_RECENT_AGENTS_KEY)!)[GW]).toEqual(list);
  });

  it("is one list per Gateway and keys remote agents by machine", () => {
    recordPhoneRecentAgent(GW, { name: "publisher@studio", agentId: "a_w", node: "Studio" });
    recordPhoneRecentAgent("http://other:4100", { name: "verifier", agentId: "a_v" });
    expect(readPhoneRecentAgents(GW)).toEqual(["a_w@studio"]);
    expect(readPhoneRecentAgents("http://other:4100")).toEqual(["a_v"]);
  });

  it("survives storage that throws on read and write", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
    expect(readPhoneRecentAgents(GW)).toEqual([]);
    recordPhoneRecentAgent(GW, { name: "verifier", agentId: "a_verifier" });
    recordPhoneRecentAgent(GW, { name: "tracker", agentId: "a_tracker" });
    expect(readPhoneRecentAgents(GW)).toEqual(["a_tracker", "a_verifier"]);
  });

  it("reloads from storage on a new session and ignores a corrupt record", () => {
    window.localStorage.setItem(PHONE_RECENT_AGENTS_KEY, JSON.stringify({ [GW]: ["a_x", 3, "a_y"] }));
    expect(readPhoneRecentAgents(GW)).toEqual(["a_x", "a_y"]);
    resetPhoneRecentAgentsForTest();
    window.localStorage.setItem(PHONE_RECENT_AGENTS_KEY, "{not json");
    expect(readPhoneRecentAgents(GW)).toEqual([]);
  });
});

describe("switcher order", () => {
  it("lists local agents A–Z, then remote agents by machine", () => {
    expect(switcherOrder(ROSTER).map(member => member.name)).toEqual([
      "Builder", "keeper", "maintainer", "Observer", "runner", "Tester", "tracker", "verifier",
      "assessor@alpha", "reviewer@laptop", "publisher@studio",
    ]);
  });

  it("puts the current agent first in Recent and caps it at five", () => {
    const ordered = switcherOrder(ROSTER);
    const keys = ["a_tracker", "a_verifier", "a_Observer", "a_gone", "a_Tester", "a_maintainer", "a_Builder"];
    expect(switcherRecent(ordered, SWITCHER_AGENT, keys).map(member => member.name))
      .toEqual(["Observer", "tracker", "verifier", "Tester", "maintainer"]);
    expect(switcherRecent(ordered, SWITCHER_AGENT, []).map(member => member.name)).toEqual(["Observer"]);
  });
});

describe("PhoneAgentSwitcher", () => {
  function seedRecent() {
    for (const name of ["maintainer", "Tester", "verifier", "tracker", "Observer"]) recordPhoneRecentAgent(GW, { name, agentId: `a_${name}` });
  }

  it("draws Recent, then All agents with its count; section labels are sticky", () => {
    seedRecent();
    const { ui } = makeUi();
    const view = render(<PhoneAgentSwitcher ui={ui} current={SWITCHER_AGENT} close={vi.fn()} settings={vi.fn()} />);
    const sections = [...view.container.querySelectorAll(".lens-agent-switcher-section")].map(node => node.textContent);
    expect(sections).toEqual(["Recent", "All agents6"]);
    const names = [...view.container.querySelectorAll(".lens-agent-switcher-name")].map(node => node.textContent);
    expect(names).toEqual(["Observer", "tracker", "verifier", "Tester", "maintainer", "Builder", "keeper", "runner", "assessor@alpha", "reviewer@laptop", "publisher@studio"]);
    expect(view.container.querySelector(".lens-agent-switcher-list")!.hasAttribute("data-peek-scroll")).toBe(true);
  });

  it("marks the current agent Now with a check and a settings button that opens agent settings", () => {
    const settings = vi.fn();
    const close = vi.fn();
    const { ui } = makeUi();
    render(<PhoneAgentSwitcher ui={ui} current={SWITCHER_AGENT} close={close} settings={settings} />);
    const current = screen.getByRole("button", { current: true });
    expect(current.textContent).toContain("Observer");
    expect(current.textContent).toContain("Now");
    expect(screen.getAllByRole("button", { name: "Agent settings" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Agent settings" }));
    expect(settings).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it("renders each state: working, idle, needs you, offline, remote @machine, unreachable, unread", () => {
    const { ui } = makeUi(ROSTER, { a_verifier: { kind: "count", count: 3 }, a_Builder: { kind: "dot" } });
    const release = reportLaneAttention(agentAttentionEndpoint(GW, ROSTER[3])!, "waiting", 2);
    const view = render(<PhoneAgentSwitcher ui={ui} current={SWITCHER_AGENT} close={vi.fn()} settings={vi.fn()} />);
    const row = (name: string) => [...view.container.querySelectorAll<HTMLElement>(".lens-agent-switcher-row")]
      .find(node => node.querySelector(".lens-agent-switcher-name")!.textContent === name)!;
    expect(row("Observer").dataset.state).toBe("working");
    expect(row("verifier").textContent).toContain("Running the composer tests");
    expect(within(row("verifier")).getByLabelText("3 unread")).toBeTruthy();
    expect(within(row("Builder")).getByLabelText("Unread messages")).toBeTruthy();
    expect(row("Tester").dataset.state).toBe("idle");
    expect(row("Tester").textContent).not.toContain("Quiet");
    expect(row("Tester").querySelector(".lens-agent-switcher-pick")?.getAttribute("aria-label")).toContain("Quiet");
    expect(row("runner").dataset.state).toBe("needs-you");
    expect(row("runner").querySelector(".nx-agent-waiting-dot")).toBeTruthy();
    expect(within(row("runner")).getByRole("img", { name: "waiting on you (2)" })).toBeTruthy();
    expect(row("keeper").dataset.state).toBe("offline");
    expect(row("keeper").hasAttribute("data-dim")).toBe(true);
    expect(row("keeper").querySelector(".nx-av-mark")!.getAttribute("data-presence")).toBe("off");
    expect(row("publisher@studio").querySelector(".nx-at-machine")!.textContent).toBe("@studio");
    expect(row("publisher@studio").querySelector(".nx-remote-avatar-mark")).toBeTruthy();
    expect(row("reviewer@laptop").dataset.state).toBe("unreachable");
    expect(row("reviewer@laptop").textContent).not.toContain("Unreachable");
    expect(row("reviewer@laptop").querySelector(".lens-agent-switcher-pick")?.getAttribute("aria-label")).toContain("Unreachable");
    // Avatars are the identicon seeded by the agent's name.
    expect(row("verifier").querySelector(".nx-identicon")).toBeTruthy();
    release();
  });

  it("writes state lines as the rail does", () => {
    expect(switcherRowLine(agent("a", { presence: "busy" }), 0, false)).toBe("Working");
    expect(switcherRowLine(agent("a"), 0, false)).toBe("Quiet");
    expect(switcherRowLine(agent("a"), 1, false)).toBe("Waiting on you");
    expect(switcherRowLine(agent("a", { presence: "offline" }), 0, false)).toBe("Offline");
    expect(switcherRowLine(agent("a", { presence: "unreachable" }), 0, false)).toBe("Unreachable");
    // waiting for sign-in is not offline.
    expect(switcherRowLine(agent("a", { presence: "needs_setup" }), 0, false)).toBe("Sign-in required");
    expect(switcherRowLine(agent("a"), 0, true)).toBe("Offline");
  });

  it("switches through the rail's open path and closes; the current agent only closes", () => {
    const close = vi.fn();
    const { ui, openAgentSession } = makeUi();
    render(<PhoneAgentSwitcher ui={ui} current={SWITCHER_AGENT} close={close} settings={vi.fn()} />);
    fireEvent.click(screen.getByText("verifier"));
    expect(close).toHaveBeenCalledTimes(1);
    expect(openAgentSession).toHaveBeenCalledWith("verifier", { agentId: "a_verifier", sessionId: "s_verifier", gatewayUrl: GW });
    fireEvent.keyDown(screen.getByRole("button", { current: true }), { key: "Enter" });
    expect(close).toHaveBeenCalledTimes(2);
    expect(openAgentSession).toHaveBeenCalledTimes(1);
  });

  it("opens an offline agent's chat too", () => {
    const { ui, openAgentSession } = makeUi();
    render(<PhoneAgentSwitcher ui={ui} current={SWITCHER_AGENT} close={vi.fn()} settings={vi.fn()} />);
    fireEvent.click(screen.getByText("keeper"));
    expect(openAgentSession).toHaveBeenCalledWith("keeper", { agentId: "a_keeper", sessionId: "s_keeper", gatewayUrl: GW });
  });

  it("filters by name or machine", () => {
    const { ui } = makeUi();
    const view = render(<PhoneAgentSwitcher ui={ui} current={SWITCHER_AGENT} close={vi.fn()} settings={vi.fn()} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search agents" }), { target: { value: "lap" } });
    expect(view.container.querySelector(".lens-agent-switcher-section")!.textContent).toBe("Results1");
    expect(screen.getByText("reviewer")).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search agents" }), { target: { value: "zzz" } });
    expect(screen.getByText("No agents match")).toBeTruthy();
  });
});
