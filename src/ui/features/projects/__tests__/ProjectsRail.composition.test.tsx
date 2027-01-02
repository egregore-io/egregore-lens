// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setRegisteredExtensionDisabled } from "@/stores/extensions/extensionHost";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { WaitingAgentRequest } from "@/ports/attention";
import { registerWaitingAgentSource } from "@/stores/attention";
import { usePublishProjectsHomeCounts } from "@/ui/extensions/projects-dashboard/projectsHomeCounts";
import { Blocks } from "lucide-react";
import { ProjectsRail } from "../ProjectsRail";
import { buildRailContract, createUnavailableCapabilities, DEFAULT_HEADER_CHROME } from "@/ui/workbench/contracts";
import * as extensions from "@/stores/extensions";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol";
import { resetRailShellForTests, setRailShellMode } from "@/stores/workbench/railShell";

vi.mock("@/plugin/workspaceTicketsDoor", () => ({
  WorkspaceTicketsSlot: () => <div>Workspace ticket list</div>,
}));

const railModel = vi.hoisted(() => ({ current: null as any }));
const inlineSections = vi.hoisted(() => ({ current: [] as any[] }));
const footerSections = vi.hoisted(() => ({ current: [] as any[] }));
const layoutPort = vi.hoisted(() => ({ current: null as any }));
const navigate = vi.hoisted(() => vi.fn());
const build = vi.hoisted(() => ({ egregoreChatEnabled: true, paneSplittingEnabled: true }));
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
  window.localStorage.removeItem("lens.workspace-rail.v1");
  vi.spyOn(extensions, "listExtensionRailContributions").mockReturnValue([{
    extension: {
      id: "lens.action-board", name: "Action Board", description: "Action Board",
      Icon: Blocks, status: "installed", chips: [], commands: [], dashboardWidgets: [],
      dockItems: [], modals: [], projectIntegrations: [], rail: [], surfaces: [],
      toasts: [], views: [], dispose: async () => {},
    },
    rail: {
      id: "board-rail", surfaceId: "action-board", label: "Action Board",
      Render: () => <div>Action Board rail</div>,
    },
  }]);
  navigate.mockClear();
  resetRailShellForTests();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// Workspace has no launcher; every other rail tab keeps it in its header.
function launcher() {
  if (!screen.queryByRole("button", { name: "Open a tab" })) {
    const bar = within(screen.getByRole("toolbar", { name: "Rail tabs" }));
    const tab = ["Nexus", "Projects", "Plugins"]
      .map((name) => bar.queryByRole("button", { name }))
      .find(Boolean);
    if (tab) fireEvent.click(tab);
    else {
      fireEvent.click(bar.getByRole("button", { name: /^More tabs/ }));
      fireEvent.click(within(screen.getByRole("dialog", { name: "More tabs" })).getByRole("button", { name: "Projects" }));
    }
  }
  fireEvent.click(screen.getByRole("button", { name: "Open a tab" }));
  return within(screen.getByRole("dialog", { name: "Open a tab" }));
}

function dock() {
  return within(screen.getByRole("toolbar", { name: "Rail tabs" }));
}

describe("ProjectsRail Workspace and collapsed spine", () => {
  it("keeps Workspace, plugin sections and the footer visible without a project switcher", () => {
    railModel.current.surfaces = [{ ownerId: "lens.action-board", surfaceId: "action-board" }];
    const { container, getByTestId, queryByTestId, getByRole, getByText } = render(<ProjectsRail />);
    expect(getByTestId("merged-rail")).toBeTruthy();
    expect(queryByTestId("rail-spine")).toBeNull();
    expect(dock().getByRole("button", { name: "Workspace", pressed: true })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Switch project" })).toBeNull();
    expect(getByRole("button", { name: "Search" })).toBeTruthy();
    expect(getByRole("button", { name: "Collapse rail" })).toBeTruthy();
    expect(getByText("Nexus agents")).toBeTruthy();
    expect(getByText("Workspace ticket list")).toBeTruthy();
    expect(getByRole("button", { name: "Settings" })).toBeTruthy();
    expect(container.querySelector('[data-rail-footer-plugin="lens.nexus"]')).not.toBeNull();
    expect(getByText("Usage strip")).toBeTruthy();
    const settings = getByRole("button", { name: "Settings" });
    expect(dock().getByRole("button", { name: "Workspace" }).compareDocumentPosition(settings)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(settings.textContent).toContain("Settings");
    expect(screen.queryByRole("button", { name: "Files in center" })).toBeNull();
    const menu = launcher();
    expect(menu.getByRole("navigation", { name: "Primary" })).toBeTruthy();
    for (const name of ["Nerve Center", "Files", "Files in center", "Browser"]) {
      expect(menu.getByRole("button", { name })).toBeTruthy();
    }
  });

  it("opens Files in center through the launcher without implicitly pinning it", () => {
    railModel.current = makeRailModel({ projectsHomeActive: true });
    const view = render(<ProjectsRail />);
    fireEvent.click(launcher().getByRole("button", { name: "Files in center" }));
    expect(navigate.mock.calls).toEqual([[{ kind: "files" }]]);
    fireEvent.click(view.getByRole("button", { name: "Collapse rail" }));
    expect(view.queryByRole("button", { name: "Files in center" })).toBeNull();
  });

  it("Nexus keeps its rail, without native chat in the expanded rail or spine", () => {
    build.egregoreChatEnabled = false;
    const view = render(<ProjectsRail />);
    expect(view.getByText("Nexus agents")).toBeTruthy();
    fireEvent.click(dock().getByRole("button", { name: "Nexus" }));
    expect(view.getByText("Nexus section")).toBeTruthy();
    expect(view.queryByText("Chat")).toBeNull();
    expect(view.queryByText("Agent sessions")).toBeNull();
    expect(view.queryByLabelText("New agent session")).toBeNull();
    fireEvent.click(view.getByLabelText("Collapse rail"));
    expect(view.queryByLabelText("Chat")).toBeNull();
    expect(view.queryByLabelText("New agent session")).toBeNull();
  });

  it("Projects on the phone bar and Files in Workspace, preserving its selected sub-tab", () => {
    build.egregoreChatEnabled = false;
    railModel.current.surfaces = [
      { ownerId: "lens.action-board", surfaceId: "action-board" }, { ownerId: "lens.nexus", surfaceId: "nexus" }];
    resetRailShellForTests({ narrow: true });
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
      expect(within(nav).getAllByRole("button").map(button => button.getAttribute("aria-label")))
        .toEqual(["Chats", "Board", "Projects"]);
      fireEvent.click(within(nav).getByRole("button", { name: "Projects" }));
      expect(railModel.current.openRailSurface).toHaveBeenCalledWith(
        "lens.projects", "projects-dashboard", {}, expect.objectContaining({ slot: "main" }));
      fireEvent.click(within(nav).getByRole("button", { name: "Chats" }));
      expect(view.getByRole("button", { name: "New session" })).toBeTruthy();
      fireEvent.click(view.getByRole("button", { name: "Workspace" }));
      const menu = within(view.getByRole("navigation", { name: "Pages" }));
      expect(menu.getByRole("button", { name: "Mock-ups" })).toBeTruthy();
      expect(menu.queryByRole("button", { name: "Files in center" })).toBeNull();
      const button = menu.getByRole("button", { name: "Files" });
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

  it("opens both pinned and unpinned phone plugins without desktop spine controls", () => {
    build.egregoreChatEnabled = false;
    const pin = { Icon: Blocks, label: "Notebook", id: "notes:pad", ownerId: "notes", surfaceId: "pad" };
    railModel.current.pinnedSurfaces = [pin];
    railModel.current.groupedSurfaces = [{ ...pin, id: "notes:index", label: "Index", surfaceId: "index" }];
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    resetRailShellForTests({ narrow: true, peek: true });
    try {
      const view = render(<ProjectsRail />);
      const click = (name:string) => fireEvent.click(screen.getByRole("button", { name }));
      expect(screen.queryByText("Show spine")).toBeNull();
      click("Installed plugins");
      expect(view.queryByText("Coming soon")).toBeNull();
      expect(view.queryByText("Pinned")).toBeNull();
      expect(screen.queryByLabelText(/pin extension/i)).toBeNull();
      expect(screen.getByRole("button", { name: "Index" })).toBeTruthy();
      click("Notebook");
      expect(railModel.current.openRailSurface).toHaveBeenCalledWith("notes", "pad");
      expect(view.container.querySelector("[data-phone-more-drawer]")).toBeNull();
      act(() => setRailShellMode("expanded"));
      expect(view.getByRole("navigation", { name: "Installed plugins" })).toBeTruthy();
    } finally {
      vi.unstubAllGlobals();
      delete document.documentElement.dataset.lensMobile;
    }
  });

  it("opens nexus-agents from the desktop Nexus rail button and highlights restored default nexus tabs", () => {
    railModel.current.surfaces = [{ ownerId: "lens.nexus", surfaceId: "nexus" }];
    layoutPort.current = makeLayoutPort({
      id: "saved-nexus",
      kind: "extension",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus",
      params: {},
      title: "Nexus",
    });
    render(<ProjectsRail />);
    const nexusButton = launcher().getByRole("button", { name: "Nexus" });
    expect(nexusButton.getAttribute("aria-current")).toBe("page");
    fireEvent.click(nexusButton);
    expect(railModel.current.openRailSurface).toHaveBeenCalledWith(
      "lens.nexus",
      "nexus-agents",
      {},
      { chrome: "main", slot: "main", title: "Agents" },
    );
  });

  it("unpins and repins Files in center in the spine without hiding the expanded entry", () => {
    window.localStorage.setItem("lens.rail.editor-pinned", "true");
    const view = render(<ProjectsRail />);
    fireEvent.contextMenu(launcher().getByRole("button", { name: "Files in center" }));
    fireEvent.click(view.getByRole("menuitem", { name: "Unpin from collapsed rail" }));
    expect(window.localStorage.getItem("lens.rail.editor-pinned")).toBe("false");
    fireEvent.click(view.getByRole("button", { name: "Collapse rail" }));
    expect(view.queryByRole("button", { name: "Files in center" })).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Expand rail" }));
    fireEvent.contextMenu(launcher().getByRole("button", { name: "Files in center" }));
    fireEvent.click(view.getByRole("menuitem", { name: "Pin to collapsed rail" }));
    fireEvent.click(view.getByRole("button", { name: "Collapse rail" }));
    fireEvent.click(view.getByRole("button", { name: "Files in center" }));
    expect(navigate.mock.calls).toEqual([[{ kind: "files" }]]);
  });

  it("leaves the footer plugin seat cleanly empty when no footer plugin is active", () => {
    footerSections.current = [];
    const { container, getByRole } = render(<ProjectsRail />);

    expect(container.querySelector('[data-rail-footer-seat="true"]')).toBeNull();
    expect(getByRole("button", { name: "Settings" })).toBeTruthy();
  });

  it("removes Projects from Places while disabled and restores it without remounting", () => {
    render(<ProjectsRail />);
    fireEvent.click(screen.getByLabelText("Collapse rail"));
    const projects = () => within(screen.getByLabelText("Places")).queryByLabelText("Projects");
    expect(projects()).toBeTruthy();
    try {
      act(() => setRegisteredExtensionDisabled("lens.projects", true));
      expect(projects()).toBeNull();
    } finally {
      act(() => setRegisteredExtensionDisabled("lens.projects", false));
    }
    expect(projects()).toBeTruthy();
  });

  it("collapses to the folded rail and expands back to the merged rail without closing the left region", () => {
    const { getByLabelText, getByTestId, queryByTestId } = render(
      <ProjectsRail />,
    );

    fireEvent.click(getByLabelText("Collapse rail"));
    expect(getByTestId("rail-spine")).toBeTruthy();
    expect(queryByTestId("merged-rail")).toBeNull();
    expect(within(getByLabelText("Places")).getByLabelText("Projects")).toBeTruthy();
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

    fireEvent.click(dock().getByRole("button", { name: "More tabs" }));
    fireEvent.click(screen.getByRole("button", { name: "Sessions" }));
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

    fireEvent.click(dock().getByRole("button", { name: "Projects" }));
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
      const { rerender } = render(
        <>
          <Counts count={3} />
          <ProjectsRail />
        </>,
      );
      const projectsBtn = launcher().getByRole("button", { name: "Projects" });
      expect(projectsBtn.getAttribute("aria-description")).toBe("4 need you");
      expect(projectsBtn.querySelector(".lens-rl-hot")?.textContent).toBe("4");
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
      fireEvent.click(projectsBtn);
      expect(railModel.current.openRailSurface).toHaveBeenCalledWith(
        "lens.projects",
        "projects-dashboard",
        {},
        { chrome: "main", slot: "main", title: "Projects Center" },
      );
    } finally {
      act(stop);
    }
  });

  it("opens Files, Browser, Search, Plugins, and Libraries from the merged rail", () => {
    const { getByRole } = render(<ProjectsRail />);

    fireEvent.click(getByRole("button", { name: "Search" }));
    expect(railModel.current.openCommandPalette).toHaveBeenCalled();

    fireEvent.click(launcher().getByRole("button", { name: "Files" }));
    expect(railModel.current.openFilesSurface).toHaveBeenCalled();

    fireEvent.click(launcher().getByRole("button", { name: "Browser" }));
    expect(railModel.current.openBrowserSurface).toHaveBeenCalled();

    fireEvent.click(launcher().getByRole("button", { name: "Plugins" }));
    expect(railModel.current.openAppPane).toHaveBeenCalledWith("extensions");

    fireEvent.click(launcher().getByRole("button", { name: "Libraries" }));
    expect(railModel.current.openAppPane).toHaveBeenCalledWith("agents");
  });

  it("offers Action Board as a rail tab without replacing Workspace or disrupting chat navigation", () => {
    layoutPort.current = makeLayoutPort({
      id: "board-main", kind: "extension", extensionId: "lens.action-board",
      extensionSurfaceId: "action-board", regionAffinity: "main", title: "Action Board",
    });
    const railContract = buildRailContract({
      id: "left", label: "Workspace",
      composition: {
        kind: "single", pane: { surfaceId: "projects", paneId: "projects", params: {} },
        paneChrome: "none", backdrop: "full-rail",
      },
      header: DEFAULT_HEADER_CHROME,
      capabilities: createUnavailableCapabilities("test"),
    });
    const view = render(<ProjectsRail railContract={railContract} />);
    expect(dock().getByRole("button", { name: "Workspace", pressed: true })).toBeTruthy();
    expect(view.queryByText("Action Board rail")).toBeNull();
    fireEvent.click(dock().getByRole("button", { name: "Action Board" }));
    expect(view.getByText("Action Board rail")).toBeTruthy();
    expect(view.getByRole("button", { name: "Settings" })).toBeTruthy();
    expect(layoutPort.current.openSurface).not.toHaveBeenCalled();
    const chat = launcher().getByRole("button", { name: "Chat" });
    expect(chat.getAttribute("aria-current")).toBeNull();
    fireEvent.click(chat);
    expect(railModel.current.focusActiveOrLatestChat).toHaveBeenCalledTimes(1);
    layoutPort.current = makeLayoutPort();
    view.rerender(<ProjectsRail railContract={railContract} />);
    expect(dock().getByRole("button", { name: "Action Board", pressed: true })).toBeTruthy();
    expect(launcher().getByRole("button", { name: "Chat", current: "page" })).toBeTruthy();
  });

  it("omits the optional board when the plugin has no contribution", () => {
    vi.mocked(extensions.listExtensionRailContributions).mockReturnValue([]);
    render(<ProjectsRail />);
    expect(dock().queryByRole("button", { name: "Action Board" })).toBeNull();
    expect(screen.queryByText("Workspace ticket list")).toBeNull();
    expect(screen.getByText("Nexus agents")).toBeTruthy();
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
      Render: ({ activePane }: { activePane?: { params?: { workspaceSection?: string } } }) => (
        <div>Nexus {activePane?.params?.workspaceSection ?? "section"}</div>
      ),
    },
  };
}

function footerSection(id: string) {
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
      label: "Usage",
      placement: "footer" as const,
      surfaceId: "nexus",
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
    projectsInventoryWitness: { current: true, sourceKey: null },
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
