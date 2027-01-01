// @vitest-environment jsdom
// an agent whose harness is on a sign-in screen (Nexus presence
// `needs_setup`) reads "Sign-in required" in the Fleet rail, the Agents list
// and cards, and the project team, from one shared mapping; it is counted
// apart from offline and its row or card reaches the sign-in lane.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentActivityLine,
  isSignInRequiredPresence,
  presenceBucket,
  presenceLabel,
  SIGN_IN_REQUIRED_LABEL,
  type NexusMember,
  type NexusStatus,
} from "./model";
import { resolveAgentActivity } from "./agentActivity";
import { healthKind, openAgentHealthLane } from "./agentHealth";
import { agentStatus } from "./components/kit";
import { AgentsGrid } from "./components/AgentsGrid";
import { AgentsView } from "./components/AgentDirectory";
import { makeRailSection } from "./components/RailSection";
import { ProjectNexusIntegrationView, projectNexusFleetRows, type ProjectNexusUi } from "./ProjectNexusIntegration";
import { briefState, supervisionLabel } from "./components/AgentBriefView";
import type { AgentBriefFacts } from "./agentBrief";
import { makeNexusPane } from "./components/NexusPane";
import { Presence } from "./shared";
import { buildProjectFleetLinkMembers } from "@/ui/extensions/projects-dashboard/projectFleet";
import type { ProjectIntegrationRuntimeLink } from "./plugin-api";
import type { NexusSnapshot } from "./store";
import type { NexusUi } from "./runtime";
import { resetJobRolesStoreForTest } from "@/stores/workbench/appChrome/jobRolesSettings";

const GATEWAY = "http://127.0.0.1:7777";

function member(overrides: Partial<NexusMember> & { name: string }): NexusMember {
  return {
    agentId: `a_${overrides.name}`,
    sessionId: `s_${overrides.name}`,
    agent: "claude",
    role: null,
    presence: "online",
    currentWork: null,
    ...overrides,
  };
}

const ROSTER: NexusMember[] = [
  member({ name: "auditor", presence: "busy", currentWork: "Reviewing" }),
  member({ name: "watcher", presence: "online" }),
  member({ name: "keeper", presence: "needs_setup", agent: "agy" }),
  member({ name: "linker", presence: "offline" }),
];

function snapshotOf(members: NexusMember[] = ROSTER): NexusSnapshot {
  return {
    status: { configured: true, connected: true, gatewayUrl: GATEWAY } as NexusStatus,
    threads: [],
    members,
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };
}

function makeUi(members: NexusMember[] = ROSTER) {
  const snapshot = snapshotOf(members);
  const openConversation = vi.fn();
  const openAgentSession = vi.fn();
  const openSurface = vi.fn();
  const ui = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      refresh: vi.fn(),
    },
    ctx: {
      storage: { get: (_key: string, fallback: unknown) => fallback, set: vi.fn() },
      fail: vi.fn(),
      nav: { openSurface },
    },
    onArchiveChange: () => () => {},
    archivedThreadNames: () => new Set<string>(),
    openConversation,
    openAgentSession,
  } as unknown as NexusUi;
  return { ui, openConversation, openAgentSession, openSurface };
}

beforeEach(() => {
  window.localStorage.clear();
  resetJobRolesStoreForTest();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe("shared status mapping", () => {
  it("maps needs_setup to Sign-in required everywhere, apart from offline", () => {
    expect(isSignInRequiredPresence("needs_setup")).toBe(true);
    expect(isSignInRequiredPresence("offline")).toBe(false);
    expect(isSignInRequiredPresence("online")).toBe(false);
    expect(presenceLabel("needs_setup")).toBe(SIGN_IN_REQUIRED_LABEL);
    expect(agentStatus("needs_setup")).toEqual({ label: SIGN_IN_REQUIRED_LABEL, tone: "warning" });
    expect(presenceBucket("needs_setup")).toBe("sign_in");
    expect(agentActivityLine(member({ name: "keeper", presence: "needs_setup" }))).toMatch(/^Sign-in required/);
    // The Needs-you health alert reads the same rule.
    expect(healthKind("needs_setup")).toBe("setup");

    const activity = resolveAgentActivity({ member: member({ name: "keeper", presence: "needs_setup" }) });
    expect(activity.laneState).toEqual({ id: "sign_in", label: SIGN_IN_REQUIRED_LABEL, tone: "warning" });
    expect(activity.presenceTone).toBe("sign-in");
    expect(activity.inactiveVeto).toBe(true);
    // Stopped by the operator still wins over the sign-in tone.
    expect(resolveAgentActivity({ member: member({ name: "keeper", presence: "needs_setup" }), operatorStopped: true }).presenceTone).toBe("off");
  });

  it("leaves online, busy and offline agents unchanged", () => {
    expect(agentStatus("busy")).toEqual({ label: "Working", tone: "good" });
    expect(agentStatus("online")).toEqual({ label: "Quiet", tone: "default" });
    expect(agentStatus("offline")).toEqual({ label: "Offline", tone: "default" });
    expect(presenceLabel("offline")).toBe("Offline");
    expect(presenceBucket("busy")).toBe("working");
    expect(presenceBucket("online")).toBe("idle");
    expect(presenceBucket("offline")).toBe("offline");
    expect(presenceBucket("unreachable")).toBe("offline");
    expect(resolveAgentActivity({ member: member({ name: "linker", presence: "offline" }) }).laneState.id).toBe("offline");
    expect(resolveAgentActivity({ member: member({ name: "linker", presence: "offline" }) }).presenceTone).toBe("off");
    expect(resolveAgentActivity({ member: member({ name: "watcher", presence: "online" }) }).presenceTone).toBe("on");
  });

  it("the sign-in action opens only agents in a health state, on their exact lane", () => {
    const { ui, openConversation } = makeUi();
    expect(openAgentHealthLane(ui, member({ name: "linker", presence: "offline" }))).toBe(false);
    expect(openConversation).not.toHaveBeenCalled();
    expect(openAgentHealthLane(ui, member({ name: "keeper", presence: "needs_setup" }))).toBe(true);
    expect(openConversation).toHaveBeenCalledWith("session", "keeper", { agentId: "a_keeper", sessionId: "s_keeper" });
  });
});

describe("Fleet rail", () => {
  it("shows Sign-in required with the warning dot and opens the agent's lane", () => {
    const { ui, openAgentSession } = makeUi();
    const Rail = makeRailSection(ui);
    render(<Rail />);
    const row = screen.getByRole("button", { name: /keeper/ });
    expect(row.getAttribute("data-sign-in")).toBe("true");
    const label = within(row).getByTestId("nexus-rail-sign-in-keeper");
    expect(label.textContent).toBe(SIGN_IN_REQUIRED_LABEL);
    expect(label.querySelector("svg.nx-sign-in-mark")).toBeTruthy();
    expect(row.querySelector(".nx-av-mark")?.getAttribute("data-presence")).toBe("sign-in");
    expect(within(row).queryByText("Offline")).toBeNull();

    fireEvent.click(row);
    expect(openAgentSession).toHaveBeenCalledWith("keeper", expect.objectContaining({ agentId: "a_keeper", sessionId: "s_keeper" }));
  });

  it("keeps online and offline rows as they were", () => {
    const { ui } = makeUi();
    const Rail = makeRailSection(ui);
    render(<Rail />);
    const linker = screen.getByRole("button", { name: /linker/ });
    expect(linker.getAttribute("data-sign-in")).toBeNull();
    expect(within(linker).getByText("Offline")).toBeTruthy();
    expect(linker.querySelector(".nx-av-mark")?.getAttribute("data-presence")).toBe("off");
    const onlineRow = screen.getByRole("button", { name: /watcher/ });
    expect(within(onlineRow).getByText("Quiet")).toBeTruthy();
    expect(onlineRow.querySelector(".nx-av-mark")?.getAttribute("data-presence")).toBe("on");
  });
});

describe("Agents list and cards", () => {
  it("counts sign-in required apart from offline", () => {
    const { ui } = makeUi();
    render(<AgentsView ui={ui} />);
    expect(screen.getByText("1 working · 1 idle · 1 sign-in required · 1 offline")).toBeTruthy();
  });

  it("keeps the count line unchanged when no agent needs sign-in", () => {
    const { ui } = makeUi(ROSTER.filter((m) => m.presence !== "needs_setup"));
    render(<AgentsView ui={ui} />);
    expect(screen.getByText("1 working · 1 idle · 1 offline")).toBeTruthy();
  });

  it("shows the Sign-in required pill and the card opens the sign-in lane", () => {
    const { ui, openConversation, openSurface } = makeUi();
    render(<AgentsGrid ui={ui} />);
    const pill = screen.getByTestId("nexus-agent-card-sign-in-keeper");
    expect(pill.textContent).toBe(SIGN_IN_REQUIRED_LABEL);
    expect(pill.getAttribute("data-tone")).toBe("warning");
    expect(pill.querySelector("svg.nx-sign-in-mark")).toBeTruthy();
    const card = screen.getByRole("button", { name: /keeper, Sign-in required/ });
    expect(card.getAttribute("data-sign-in")).toBe("true");
    expect(within(card).queryByText("Offline")).toBeNull();
    fireEvent.click(card);
    expect(openConversation).toHaveBeenCalledWith("session", "keeper", { agentId: "a_keeper", sessionId: "s_keeper" });
    expect(openSurface).not.toHaveBeenCalled();
  });

  it("online and offline cards still open the profile", () => {
    const { ui, openConversation, openSurface } = makeUi();
    render(<AgentsGrid ui={ui} />);
    const linker = screen.getByRole("button", { name: "View profile for linker" });
    expect(within(linker).getAllByText("Offline").length).toBeGreaterThan(0);
    expect(linker.getAttribute("data-sign-in")).toBeNull();
    fireEvent.click(linker);
    fireEvent.click(screen.getByRole("button", { name: "View profile for watcher" }));
    expect(openSurface).toHaveBeenCalledTimes(2);
    expect(openConversation).not.toHaveBeenCalled();
  });
});

describe("project team", () => {
  function link(agentId: string): ProjectIntegrationRuntimeLink {
    return {
      id: `link-${agentId}`,
      project_id: "project-7",
      kind: "nexus-agent",
      source: GATEWAY,
      target_id: agentId,
      role: "related",
      created_at: 1,
      updated_at: 1,
      metadata: {},
      provider_id: "lens.nexus",
      integration_id: "nexus",
    };
  }
  function projectUi(): ProjectNexusUi {
    const snapshot = snapshotOf();
    return {
      store: { getSnapshot: () => snapshot, subscribe: () => () => undefined, refresh: async () => undefined },
      conversationRows: vi.fn(async () => []),
    } as unknown as ProjectNexusUi;
  }

  it("draws the sign-in dot and label, says it, and keeps the row's open", () => {
    const onSelect = vi.fn();
    render(
      <ProjectNexusIntegrationView
        ui={projectUi()}
        mode="summary"
        projectId="project-7"
        runtimeLinks={[link("a_keeper"), link("a_linker"), link("a_watcher")]}
        selectedId={null}
        onSelect={onSelect}
      />,
    );
    const signInRow = screen.getByRole("button", { name: `keeper, ${SIGN_IN_REQUIRED_LABEL}` });
    expect(signInRow.querySelector(".nx-project-presence")?.getAttribute("data-state")).toBe("sign-in");
    const badge = screen.getByTestId("projects-fleet-sign-in-a_keeper");
    expect(badge.textContent).toBe(SIGN_IN_REQUIRED_LABEL);
    expect(badge.querySelector("svg.nx-sign-in-mark")).toBeTruthy();
    fireEvent.click(signInRow);
    expect(onSelect).toHaveBeenCalledWith("link-a_keeper");

    const linker = screen.getByRole("button", { name: "linker, offline" });
    expect(linker.querySelector(".nx-project-presence")?.getAttribute("data-state")).toBe("offline");
    const onlineRow = screen.getByRole("button", { name: "watcher, online" });
    expect(onlineRow.querySelector(".nx-project-presence")?.getAttribute("data-state")).toBe("online");
    expect(screen.queryByTestId("projects-fleet-sign-in-a_linker")).toBeNull();
  });
});

describe("agent brief", () => {
  const facts = (presence: string) => ({
    presence,
    connection: null,
    runtimeStopped: false,
    operatorStopped: false,
    live: { turnActive: false, compactionActive: false, telemetry: null },
  }) as unknown as AgentBriefFacts;

  it("says Sign-in required in the warning tone, not Needs setup", () => {
    expect(briefState(facts("needs_setup"), false)).toMatchObject({ label: SIGN_IN_REQUIRED_LABEL, tone: "warning" });
    expect(supervisionLabel(facts("needs_setup"))).toBe(SIGN_IN_REQUIRED_LABEL);
    // Others unchanged.
    expect(briefState(facts("offline"), false).label).toBe("Offline");
    expect(briefState(facts("online"), false).label).toBe("Quiet");
    expect(supervisionLabel(facts("offline"))).toBe("Offline");
  });
});

describe("project Fleet data for the Projects host", () => {
  function link(agentId: string): ProjectIntegrationRuntimeLink {
    return {
      id: `link-${agentId}`, project_id: "project-7", kind: "nexus-agent", source: GATEWAY, target_id: agentId,
      role: "related", created_at: 1, updated_at: 1, metadata: {}, provider_id: "lens.nexus", integration_id: "nexus",
    };
  }

  it("reports sign-in as the closest host state with the shared label as its detail", () => {
    const links = [link("a_keeper"), link("a_linker"), link("a_watcher")];
    const rows = projectNexusFleetRows(links, snapshotOf());
    const signInRow = rows.find((row) => row.linkId === "link-a_keeper")!;
    // ProjectFleetLinkState is a closed host enum: "unavailable", never "offline".
    expect(signInRow.state).toBe("unavailable");
    expect(signInRow.detail).toBe(SIGN_IN_REQUIRED_LABEL);
    expect(signInRow.detailMark).toBeUndefined();
    expect(signInRow.agentId).toBe("a_keeper");
    expect(rows.find((row) => row.linkId === "link-a_linker")!.state).toBe("offline");
    expect(rows.find((row) => row.linkId === "link-a_watcher")!.state).toBe("online");

    // The host admits the row and shows the label; the row still opens.
    const members = buildProjectFleetLinkMembers({
      projectId: "project-7",
      links: links as never,
      providers: [{
        extensionId: "lens.nexus", integrationId: "nexus", providerTitle: "Nexus",
        declaration: { kinds: ["nexus-agent"], label: "Linked agent" } as never,
        rows,
      }],
    });
    const hostSignInMember = members.find((member) => member.linkId === "link-a_keeper")!;
    expect(hostSignInMember.detail).toBe(SIGN_IN_REQUIRED_LABEL);
    expect(hostSignInMember.openable).toBe(true);
    expect(members.find((member) => member.linkId === "link-a_linker")!.statusLabel).toBe("offline");
  });
});

describe("Agents on the bus", () => {
  it("draws the sign-in mark and words for a sign-in agent; others keep their dot", () => {
    const { ui } = makeUi();
    const paneUi = Object.assign(ui, { onLaneChange: () => () => {}, activeLane: () => null }) as NexusUi;
    const Pane = makeNexusPane(paneUi);
    render(<Pane />);
    const pane = screen.getByTestId("nexus-pane");
    const signInRow = within(pane).getByText("keeper").closest(".nx-member")!;
    const mark = signInRow.querySelector(".nx-presence-sign-in")!;
    expect(mark.getAttribute("aria-label")).toBe(SIGN_IN_REQUIRED_LABEL);
    expect(mark.querySelector("svg.nx-sign-in-mark")).toBeTruthy();
    expect(signInRow.querySelector(".nx-member-meta")!.textContent).toBe(SIGN_IN_REQUIRED_LABEL);
    const linker = within(pane).getByText("linker").closest(".nx-member")!;
    expect(linker.querySelector(".nx-presence.nx-off")).toBeTruthy();
    expect(linker.querySelector(".nx-member-meta")!.textContent).toBe("on the bus");
    const onlineRow = within(pane).getByText("watcher").closest(".nx-member")!;
    expect(onlineRow.querySelector(".nx-presence.nx-on")).toBeTruthy();
  });

  it("Presence keeps its dot for live, offline and unreachable", () => {
    const { container } = render(<><Presence on presence="online" /><Presence on={false} presence="offline" /><Presence on={false} presence="unreachable" /></>);
    expect(container.querySelectorAll(".nx-presence-sign-in")).toHaveLength(0);
    expect(container.querySelector(".nx-on")).toBeTruthy();
    expect(container.querySelector(".nx-off")).toBeTruthy();
    expect(container.querySelector(".nx-unreachable")).toBeTruthy();
  });
});
