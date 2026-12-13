// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import type { WaitingAgentRequest } from "@/ports/attention";
import { registerWaitingAgentSource } from "@/stores/attention";
import { usePublishProjectsHomeCounts } from "@/ui/extensions/projects-dashboard/projectsHomeCounts";
import { Blocks } from "lucide-react";
import { ProjectsRail } from "../ProjectsRail";
import type { ProjectRailSlotContribution } from "../projectRailSlots";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol";
import { resetRailShellForTests } from "@/stores/workbench/railShell";

const railModel = vi.hoisted(() => ({ current: null as any }));
const inlineSections = vi.hoisted(() => ({ current: [] as any[] }));
const footerSections = vi.hoisted(() => ({ current: [] as any[] }));
const layoutPort = vi.hoisted(() => ({ current: null as any }));
const navigate = vi.hoisted(() => vi.fn());
const build = vi.hoisted(() => ({ egregoreChatEnabled: true }));
vi.mock("@/lib/buildFeatures", () => build);

vi.mock("@/stores/workbench/navigation/NavigationProvider", async (original) => ({
  ...await original<typeof import("@/stores/workbench/navigation/NavigationProvider")>(),
  useNavigationOptional: () => ({ to: navigate }),
}));

vi.mock("../rail/useProjectsRailModel", () => ({
  useProjectsRailModel: () => railModel.current,
}));

vi.mock("../projectRailSlots", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../projectRailSlots")>();
  return {
    ...actual,
    listInlineRailSections: () => inlineSections.current,
    listFooterRailSections: () => footerSections.current,
  };
});

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPort: () => layoutPort.current,
}));

beforeEach(() => {
  build.egregoreChatEnabled = true;
  railModel.current = makeRailModel();
  inlineSections.current = [inlineSection("home")];
  footerSections.current = [footerSection("usage-strip")];
  layoutPort.current = makeLayoutPort();
  window.localStorage.removeItem("lens.rail.editor-pinned");
  navigate.mockClear();
  resetRailShellForTests();
});

afterEach(cleanup);

// v27 merged left rail + 48px collapsed spine contract (Iteration 5, B-007..B-070):
// - Expanded: ONE merged sidebar column (no spine alongside it), with project
//   switcher + search + collapse header, 4 primary destinations, inline plugin
//   sections + folded Agent sessions + Workspace doors, and sticky footer with
//   the generic footer plugin seat + Settings.
// - Collapsed: 48px icon spine with v27's ordered controls and expand button.
describe("ProjectsRail v27 merged rail and 48px spine contract", () => {
  it("renders ONE merged column when expanded (no spine alongside it) with inline sections, Agent sessions, Workspace, and footer seat", () => {
    const { container, getByTestId, queryByTestId, getByRole, getByText } =
      render(<ProjectsRail />);

    expect(getByTestId("merged-rail")).toBeTruthy();
    expect(queryByTestId("rail-spine")).toBeNull();
    expect(getByRole("navigation", { name: "Primary" })).toBeTruthy();
    expect(getByRole("button", { name: "Switch project" })).toBeTruthy();
    expect(getByRole("button", { name: "Search" })).toBeTruthy();
    expect(getByRole("button", { name: "Collapse rail" })).toBeTruthy();
    expect(getByText("Nexus section")).toBeTruthy();
    expect(getByText("Agent sessions")).toBeTruthy();
    expect(getByRole("region", { name: "Workspace" })).toBeTruthy();
    expect(getByRole("button", { name: "Nerve Center" })).toBeTruthy();
    expect(getByRole("button", { name: "Files" })).toBeTruthy();
    expect(getByRole("button", { name: "Files in center" })).toBeTruthy();
    expect(getByRole("button", { name: "Browser" })).toBeTruthy();
    expect(getByRole("button", { name: "Settings" })).toBeTruthy();
    expect(
      container.querySelector('[data-rail-footer-plugin="lens.cli-manager"]'),
    ).not.toBeNull();
    expect(getByText("Usage strip")).toBeTruthy();
  });

  it("opens Files in center from primary navigation and the default-pinned spine, even in Projects Center", () => {
    railModel.current = makeRailModel({ projectsHomeActive: true });
    const view = render(<ProjectsRail />);
    expect(view.queryByRole("region", { name: "Workspace" })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Files in center" }));
    fireEvent.click(view.getByRole("button", { name: "Collapse rail" }));
    fireEvent.click(view.getByRole("button", { name: "Files in center" }));
    expect(navigate.mock.calls).toEqual([[{ kind: "files" }], [{ kind: "files" }]]);
  });

  it("Nexus keeps its rail, without native chat in the expanded rail or spine", () => {
    build.egregoreChatEnabled = false;
    const view = render(<ProjectsRail />);
    expect(view.getByText("Nexus section")).toBeTruthy();
    expect(view.queryByText("Chat")).toBeNull();
    expect(view.queryByText("Agent sessions")).toBeNull();
    expect(view.queryByLabelText("New agent session")).toBeNull();
    fireEvent.click(view.getByLabelText("Collapse rail"));
    expect(view.queryByLabelText("Chat")).toBeNull();
    expect(view.queryByLabelText("New agent session")).toBeNull();
  });

  it("Projects on the phone bar and Files in More, preserving its selected sub-tab", () => {
    build.egregoreChatEnabled = false;
    railModel.current.surfaces = [{ ownerId: "lens.action-board", surfaceId: "action-board" }];
    const id = "files-right";
    const layout = layoutPort.current;
    layout.focusSurface = vi.fn();
    layout.state.floating = [];
    layout.state.surfaces[id] = { kind: "files", title: "Files", id, params: { filesMode: "browse" } };
    layout.state.regions.right = {
      mode: "open", activeSurfaceId: id, tree: { type: "leaf", surfaceId: id, id: "right" },
    };
    layout.state.regions.bottom = { mode: "closed", tree: null };
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    try {
      const view = render(<ProjectsRail />);
      expect(view.queryByRole("button", { name: "Files in center" })).toBeNull();
      const nav = view.getByRole("navigation", { name: "Workspace" });
      expect(within(nav).getAllByRole("button").map(button => button.textContent))
        .toEqual(["Chats", "Board", "Projects", "More"]);
      fireEvent.click(within(nav).getByRole("button", { name: "Projects" }));
      expect(railModel.current.openRailSurface).toHaveBeenCalledWith(
        "lens.projects", "projects-dashboard", {}, expect.objectContaining({ slot: "main" }));
      fireEvent.click(within(nav).getByRole("button", { name: "More" }));
      expect(view.getByRole("button", { name: "Mock-ups" })).toBeTruthy();
      const button = view.getByRole("button", { name: "Files" });
      fireEvent.click(button);
      expect(navigate).not.toHaveBeenCalled();
      expect(layout.focusSurface).toHaveBeenCalledExactlyOnceWith(id);
      expect(layout.openSurface).not.toHaveBeenCalled();
      expect(view.queryByText("Agent sessions")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      delete document.documentElement.dataset.lensMobile;
    }
  });

  it("unpins and repins Files in center in the spine without hiding the expanded entry", () => {
    const view = render(<ProjectsRail />);
    fireEvent.contextMenu(view.getByRole("button", { name: "Files in center" }));
    fireEvent.click(view.getByRole("menuitem", { name: "Unpin from collapsed rail" }));
    expect(window.localStorage.getItem("lens.rail.editor-pinned")).toBe("false");
    fireEvent.click(view.getByRole("button", { name: "Collapse rail" }));
    expect(view.queryByRole("button", { name: "Files in center" })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Expand rail" }));
    fireEvent.contextMenu(view.getByRole("button", { name: "Files in center" }));
    fireEvent.click(view.getByRole("menuitem", { name: "Pin to collapsed rail" }));
    fireEvent.click(view.getByRole("button", { name: "Collapse rail" }));
    expect(view.getByRole("button", { name: "Files in center" })).toBeTruthy();
  });

  it("leaves the footer plugin seat cleanly empty when no footer plugin is active", () => {
    footerSections.current = [];
    const { container, getByRole } = render(<ProjectsRail />);

    expect(container.querySelector('[data-rail-footer-seat="true"]')).toBeNull();
    expect(getByRole("button", { name: "Settings" })).toBeTruthy();
  });

  it("collapses to the 48px spine and expands back to the merged rail without closing the left region", () => {
    const { getByLabelText, getByTestId, queryByTestId } = render(
      <ProjectsRail />,
    );

    fireEvent.click(getByLabelText("Collapse rail"));
    expect(getByTestId("rail-spine")).toBeTruthy();
    expect(queryByTestId("merged-rail")).toBeNull();
    expect(getByLabelText("Projects")).toBeTruthy();
    expect(getByLabelText("Chat")).toBeTruthy();
    expect(getByLabelText("New agent session")).toBeTruthy();
    expect(getByLabelText("Plugins")).toBeTruthy();
    expect(getByLabelText("Settings")).toBeTruthy();
    expect(layoutPort.current.closeRegion).not.toHaveBeenCalled();

    fireEvent.click(getByLabelText("Expand rail"));
    expect(getByTestId("merged-rail")).toBeTruthy();
    expect(queryByTestId("rail-spine")).toBeNull();
    expect(layoutPort.current.closeRegion).not.toHaveBeenCalled();
  });

  it("labels the aggregate Projects sessions list and shows live count hint", () => {
    railModel.current = makeRailModel({
      sessionSectionSummary: "Recent 5 · 12 total",
      runningSessions: [
        {
          id: "s-live",
          title: "Active run",
          provider: "claude",
          scaffolds: [],
          created_at: Date.now() - 60_000,
          updated_at: Date.now(),
          is_current: false,
          is_running: true,
          project_id: null,
        },
      ],
    });
    const { container } = render(<ProjectsRail />);

    expect(container.textContent).toContain("Recent 5 · 12 total");
    expect(container.textContent).toContain("1 live");
  });

  it("switches Projects Center to its searchable project index inside the merged rail", () => {
    railModel.current = makeRailModel({
      projectsHomeActive: true,
      projectGroups: [
        {
          project: { id: "p1", name: "Egregore", color: null },
          sessions: [
            {
              id: "s1",
              title: "Live work",
              provider: "test",
              scaffolds: [],
              created_at: Date.now() - 120_000,
              updated_at: Date.now() - 60_000,
              is_current: false,
              is_running: true,
              project_id: "p1",
            },
          ],
        },
      ],
    });
    layoutPort.current = makeLayoutPort({
      id: "projects-main",
      kind: "extension",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      regionAffinity: "main",
      title: "Projects",
    });

    const { container, getByRole, getByText, queryByText } = render(
      <ProjectsRail />,
    );

    const projectSearch = getByRole("searchbox", { name: "Search projects" });
    expect(projectSearch).toBeTruthy();
    expect(getByText("Egregore")).toBeTruthy();
    expect(
      getByRole("button", { name: "Egregore" }).getAttribute("aria-expanded"),
    ).toBe("false");
    expect(container.querySelector('[data-rail-band="sessions"]')).toBeNull();
    fireEvent.change(projectSearch, { target: { value: "missing" } });
    expect(queryByText("Egregore")).toBeNull();
    expect(getByText("No projects match.")).toBeTruthy();
  });

  it("shows the needs-you queue total on Projects in the merged primary nav", () => {
    railModel.current = makeRailModel({
      projectsHomeActive: true,
    });
    layoutPort.current = makeLayoutPort({
      id: "projects-main",
      kind: "extension",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      regionAffinity: "main",
      title: "Projects",
    });
    const fleets = new Map();
    function Counts({ count }: { count: number }) {
      usePublishProjectsHomeCounts("projects-main", { p: count }, fleets);
      return null;
    }
    let pending: readonly WaitingAgentRequest[] = [
      {
        key: "offer",
        kind: "question",
        title: "Choose a format",
        openedAtMs: 1,
        agent: { name: "Ray", harnessLabel: "Codex" },
        projectId: null,
        control: {
          id: "r",
          key: "offer",
          purpose: "elicitation_form",
          audience: "user",
          placement: "dock",
          targetId: "ray",
          sessionId: "s1",
          allowedActions: ["accept", "decline"],
          instructions: "Choose a format",
          metadata: {},
          resolution: null,
          respond: vi.fn(),
        },
      },
    ];
    let notify = () => {};
    const stop = registerWaitingAgentSource({
      getSnapshot: () => pending,
      subscribe(listener) {
        notify = listener;
        return () => {};
      },
    });
    try {
      const { getByRole, rerender } = render(
        <>
          <Counts count={3} />
          <ProjectsRail />
        </>,
      );
      const projectsBtn = getByRole("button", { name: "Projects" });
      expect(projectsBtn.getAttribute("aria-description")).toBe("4 need you");
      expect(projectsBtn.querySelector(".lens-rl-hot")?.textContent).toBe("4");
      fireEvent.click(projectsBtn);
      expect(railModel.current.openRailSurface).toHaveBeenCalledWith(
        "lens.projects",
        "projects-dashboard",
        {},
        { chrome: "main", slot: "main", title: "Projects Center" },
      );
      act(() => {
        pending = [];
        notify();
      });
      expect(projectsBtn.querySelector(".lens-rl-hot")?.textContent).toBe("3");
      rerender(
        <>
          <Counts count={0} />
          <ProjectsRail />
        </>,
      );
      expect(projectsBtn.querySelector(".lens-rl-hot")).toBeNull();
    } finally {
      act(stop);
    }
  });

  it("opens Files, Browser, Search, Plugins, and Libraries from the merged rail", () => {
    const { getByRole } = render(<ProjectsRail />);

    fireEvent.click(getByRole("button", { name: "Search" }));
    expect(railModel.current.openCommandPalette).toHaveBeenCalled();

    fireEvent.click(getByRole("button", { name: "Files" }));
    expect(railModel.current.openFilesSurface).toHaveBeenCalled();

    fireEvent.click(getByRole("button", { name: "Browser" }));
    expect(railModel.current.openBrowserSurface).toHaveBeenCalled();

    fireEvent.click(getByRole("button", { name: "Plugins" }));
    expect(railModel.current.openAppPane).toHaveBeenCalledWith("extensions");

    fireEvent.click(getByRole("button", { name: "Libraries" }));
    expect(railModel.current.openAppPane).toHaveBeenCalledWith("agents");
  });

  it("renders Chat in the merged primary nav and navigates back to chat when an extension rail like Action Board takes over", () => {
    const extensionSlot = {
      activePane: {
        active: true,
        chrome: "main",
        extensionId: "lens.action-board",
        extensionSurfaceId: "action-board",
        id: "extension:lens.action-board:action-board",
        kind: "extension",
        slot: "main",
        surfaceId: "action-board",
        title: "Action Board",
      },
      id: "extension:lens.action-board:action-board-rail",
      label: "Action Board",
      ownerId: "lens.action-board",
      ownerKind: "extension",
      Render: () => <div data-testid="action-board-takeover">Action Board rail</div>,
    } as ProjectRailSlotContribution;

    railModel.current = makeRailModel({
      activeRailRender: extensionSlot.Render,
      activeRailSlot: extensionSlot,
    });
    layoutPort.current = makeLayoutPort({
      id: "extension:lens.action-board:action-board:main",
      kind: "extension",
      extensionId: "lens.action-board",
      extensionSurfaceId: "action-board",
      regionAffinity: "main",
      title: "Action Board",
    });

    const { getByRole, getByTestId, queryByText, rerender } = render(<ProjectsRail />);

    expect(getByTestId("action-board-takeover")).toBeTruthy();
    expect(queryByText("Agent sessions")).toBeNull();

    const primaryNav = getByRole("navigation", { name: "Primary" });
    const navLabels = Array.from(primaryNav.querySelectorAll("button")).map((btn) =>
      btn.textContent?.trim(),
    );
    expect(navLabels.slice(0, 2)).toEqual(["Projects", "Chat"]);
    expect(navLabels[navLabels.length - 1]).toBe("Plugins");

    const chatBtn = getByRole("button", { name: "Chat" });
    expect(chatBtn.getAttribute("aria-current")).toBeNull();
    fireEvent.click(chatBtn);
    expect(railModel.current.focusActiveOrLatestChat).toHaveBeenCalledTimes(1);

    railModel.current = makeRailModel();
    layoutPort.current = makeLayoutPort();
    rerender(<ProjectsRail />);

    const activeChatBtn = getByRole("button", { name: "Chat" });
    expect(activeChatBtn.getAttribute("aria-current")).toBe("page");
    expect(activeChatBtn.classList.contains("is-active")).toBe(true);
  });

  it("seats a contextual takeover rail inside the merged rail while keeping primary nav and sticky footer", () => {
    railModel.current = makeRailModel({
      activeRailRender: () => <div data-testid="takeover-slot">Slot</div>,
      activeRailSlot: {
        activePane: {
          active: true,
          chrome: "main",
          extensionId: "lens.cli-manager",
          extensionSurfaceId: "cli-manager",
          id: "pane",
          kind: "extension",
          slot: "main",
          surfaceId: "cli-manager",
          title: "CLI Manager",
        },
        id: "extension:lens.cli-manager:cli-manager-nav",
        label: "CLI Manager",
        ownerId: "lens.cli-manager",
        ownerKind: "extension",
        Render: () => <div data-testid="takeover-slot">Slot</div>,
      } as ProjectRailSlotContribution,
    });

    const { getByTestId, getByRole } = render(<ProjectsRail />);

    expect(getByTestId("takeover-slot")).toBeTruthy();
    expect(getByRole("navigation", { name: "Primary" })).toBeTruthy();
    expect(getByRole("button", { name: "Settings" })).toBeTruthy();
  });
});

function inlineSection(id: string) {
  return {
    extension: {
      Icon: Blocks,
      id: "lens.nexus",
      name: "Nexus",
      description: "Nexus",
      status: "installed",
      surfaces: [],
    },
    rail: {
      id,
      label: "Nexus",
      placement: "section" as const,
      surfaceId: "nexus",
      Render: () => <div>Nexus section</div>,
    },
  };
}

function footerSection(id: string) {
  return {
    extension: {
      Icon: Blocks,
      id: "lens.cli-manager",
      name: "CLI Manager",
      description: "CLI Manager",
      status: "installed",
      surfaces: [],
    },
    rail: {
      id,
      label: "Usage",
      placement: "footer" as const,
      surfaceId: "cli-manager",
      Render: () => <div>Usage strip</div>,
    },
  };
}

function makeRailModel(overrides: Record<string, unknown> = {}) {
  return {
    activeAncestorIds: new Set<string>(),
    activePaneContributionId: null,
    activeProjectRailScope: null,
    activeRailRender: null,
    activeRailSlot: null,
    activeSurfaceKey: null,
    addRailProjectFolder: vi.fn(),
    agentsOpen: true,
    cancelSessionPrompt: vi.fn(),
    closePage: vi.fn(),
    contributedSurfacesOpen: true,
    deletingSessionIds: new Set<string>(),
    focusActiveOrLatestChat: vi.fn(),
    generatingNameIds: new Set<string>(),
    groupedSurfaces: [],
    handleAddProjectFolder: vi.fn(),
    handleAddSessionToProject: vi.fn(),
    handleDeleteSession: vi.fn(),
    handleGenerateSessionName: vi.fn(),
    handleMoveSessionToProject: vi.fn(),
    handleOpenCreateProject: vi.fn(),
    handleRemoveSessionFromProject: vi.fn(),
    handleRenameSession: vi.fn(),
    handleSetSessionArchived: vi.fn(),
    isExtensionPinned: vi.fn(() => false),
    isPinned: vi.fn(() => false),
    openAppPane: vi.fn(),
    openBrowserSurface: vi.fn(),
    openCommandPalette: vi.fn(),
    openFilesSurface: vi.fn(),
    openRailSurface: vi.fn(),
    openSession: vi.fn(),
    openSessionSearch: vi.fn(),
    openSettingsPage: vi.fn(),
    pinnedOpen: true,
    pinnedSessions: [],
    pinnedSurfaces: [],
    profileGroups: [],
    projectGroups: [],
    projectsHomeActive: false,
    projectNameById: new Map<string, string>(),
    projects: [],
    projectsError: null,
    projectsOpen: true,
    ready: true,
    runningOpen: true,
    runningSessions: [],
    sessionPrompt: null,
    sessionSectionSessions: [],
    sessionSectionSummary: null,
    sessionSourceById: new Map<string, "N" | "E">(),
    sessionTree: [],
    sessionsError: null,
    sessionsLoading: false,
    sessionsOpen: false,
    setAgentsOpen: vi.fn(),
    setContributedSurfacesOpen: vi.fn(),
    setPinnedOpen: vi.fn(),
    setProjectsOpen: vi.fn(),
    setRunningOpen: vi.fn(),
    setSessionsOpen: vi.fn(),
    setView: vi.fn(),
    shouldHighlightSession: vi.fn(() => false),
    startNewChat: vi.fn(),
    startNewRailProjectChat: vi.fn(),
    submitSessionPrompt: vi.fn(),
    surfaces: [],
    toggleExtensionPin: vi.fn(),
    togglePin: vi.fn(),
    view: "recent" as const,
    windows: { activePaneId: null, panes: {}, slots: {} },
    ...overrides,
  };
}

function makeLayoutPort(activeSurface?: Record<string, unknown>) {
  const active = activeSurface ?? {
    closePolicy: "locked",
    id: "chat-main",
    kind: "chat",
    regionAffinity: "main",
    title: "Chat",
  };
  const activeId = String(active.id);
  const state = {
    activeSurfaceId: activeId,
    regions: {
      left: { mode: "open" },
      main: { activeSurfaceId: activeId },
    },
    surfaces: {
      [activeId]: active,
    },
  } as unknown as WorkbenchLayoutState;

  return {
    state,
    closeRegion: vi.fn(),
    restoreRegion: vi.fn(),
    closeSurface: vi.fn(),
    openSurface: vi.fn(),
    replaceRegionSurface: vi.fn(),
  };
}
