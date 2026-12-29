// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { WaitingAgentRequest } from "@/ports/attention";
import { registerWaitingAgentSource } from "@/stores/attention";
import { usePublishProjectsHomeCounts } from "@/ui/extensions/projects-dashboard/projectsHomeCounts";
import { PAGE, resetLeftRailForTests, setPages } from "@/ui/features/left-rail/leftRailPreferences";
import { Blocks } from "lucide-react";
import { ProjectsRail } from "../ProjectsRail";
import { buildRailContract, createUnavailableCapabilities, DEFAULT_HEADER_CHROME } from "@/ui/workbench/contracts";
import * as extensions from "@/stores/extensions";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol";
import { resetRailShellForTests } from "@/stores/workbench/railShell";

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

/** A page of the rail: by its icon, or behind "All pages". */
function railPage(name: string) {
  const pages = within(screen.getByRole("region", { name: "Pages" }));
  const icon = pages.queryByRole("button", { name });
  if (icon) return icon;
  if (!pages.queryByRole("textbox", { name: "Find a page" })) fireEvent.click(pages.getByRole("button", { name: "All pages" }));
  return pages.getByRole("button", { name: new RegExp(`^${name}`) });
}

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
  it("keeps the Workspace, the pages and the foot visible without a project switcher", () => {
    railModel.current.surfaces = [{ ownerId: "lens.action-board", surfaceId: "action-board", label: "Action Board", Icon: Blocks }];
    const { getByTestId, queryByTestId, getByRole, getByText } = render(<ProjectsRail />);
    expect(getByTestId("merged-rail")).toBeTruthy();
    expect(queryByTestId("rail-spine")).toBeNull();
    expect(screen.queryByRole("button", { name: "Switch project" })).toBeNull();
    for (const name of ["Search", "Collapse rail", "Settings"]) expect(getByRole("button", { name })).toBeTruthy();
    expect(getByText("Usage strip")).toBeTruthy();
    for (const name of ["Projects", "Files", "Browser", "Plugins"]) expect(railPage(name)).toBeTruthy();
  });

  it("opens Files in the center from the rail", () => {
    railModel.current = makeRailModel({ projectsHomeActive: true });
    render(<ProjectsRail />);
    fireEvent.click(railPage("Files"));
    expect(navigate.mock.calls).toEqual([[{ kind: "files" }]]);
  });

  it("offers no native chat where Lens is built without it, in the open and in the folded rail", () => {
    build.egregoreChatEnabled = false;
    const view = render(<ProjectsRail />);
    expect(view.queryByText("Chat")).toBeNull();
    expect(view.queryByText("Agent sessions")).toBeNull();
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
      const menu = launcher();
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

  it("opens the parts of the Plugins page on the phone, without desktop spine controls", () => {
    build.egregoreChatEnabled = false;
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    resetRailShellForTests({ narrow: true, peek: true });
    try {
      const view = render(<ProjectsRail />);
      fireEvent.click(dock().getByRole("button", { name: /^More tabs/ }));
      expect(screen.queryByText("Show spine")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Plugins" }));
      expect(screen.queryByLabelText(/pin extension/i)).toBeNull();
      fireEvent.click(screen.getByTestId("plugins-skills"));
      expect(railModel.current.openAppPane).toHaveBeenCalledWith("extensions");
      expect(view.container.querySelector("[data-phone-more-drawer]")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      delete document.documentElement.dataset.lensMobile;
    }
  });

  it("leaves the footer plugin seat cleanly empty when no footer plugin is active", () => {
    footerSections.current = [];
    const { container, getByRole } = render(<ProjectsRail />);

    expect(container.querySelector('[data-rail-footer-seat="true"]')).toBeNull();
    expect(getByRole("button", { name: "Settings" })).toBeTruthy();
  });

  it("collapses to the folded rail and expands back without closing the left region", () => {
    const { getByLabelText, getByTestId, queryByTestId } = render(
      <ProjectsRail />,
    );

    fireEvent.click(getByLabelText("Collapse rail"));
    expect(getByTestId("rail-spine")).toBeTruthy();
    expect(queryByTestId("merged-rail")).toBeNull();
    expect(getByLabelText("Projects")).toBeTruthy();
    expect(getByLabelText("Settings")).toBeTruthy();
    expect(layoutPort.current.closeRegion).not.toHaveBeenCalled();

    fireEvent.click(getByLabelText("Expand rail"));
    expect(getByTestId("merged-rail")).toBeTruthy();
    expect(queryByTestId("rail-spine")).toBeNull();
    expect(layoutPort.current.closeRegion).not.toHaveBeenCalled();
  });

  it("keeps Files in the folded rail when it is pinned there, also without a place in the open one", () => {
    window.localStorage.removeItem("lens.left-rail.v1");
    resetLeftRailForTests();
    setPages([PAGE.board]);
    try {
      const view = render(<ProjectsRail />);
      const choose = (name: string) => {
        fireEvent.contextMenu(railPage("Files"));
        fireEvent.click(view.getByRole("menuitem", { name }));
      };
      choose("Pin to collapsed rail");
      expect(window.localStorage.getItem("lens.rail.editor-pinned")).toBe("true");
      fireEvent.click(view.getByRole("button", { name: "Collapse rail" }));
      const folded = () => within(screen.getByRole("toolbar", { name: "Pages" }));
      fireEvent.click(folded().getByRole("button", { name: "Files" }));
      expect(navigate.mock.calls).toEqual([[{ kind: "files" }]]);
      choose("Unpin from collapsed rail");
      expect(folded().queryByRole("button", { name: "Files" })).toBeNull();
    } finally {
      window.localStorage.removeItem("lens.left-rail.v1");
      resetLeftRailForTests();
    }
  });

  it("marks Projects while something there needs the person", () => {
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
      const waits = () => within(railPage("Projects")).queryByRole("img", { name: "Something there needs you" });
      expect(waits()).toBeTruthy();
      act(() => {
        pending = [];
        notify();
      });
      expect(waits()).toBeTruthy();
      rerender(
        <>
          <Counts count={0} />
          <ProjectsRail />
        </>,
      );
      expect(waits()).toBeNull();
      fireEvent.click(railPage("Projects"));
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

  it("opens Search, Browser, Plugins and Libraries from the rail", () => {
    const { getByRole } = render(<ProjectsRail />);

    fireEvent.click(getByRole("button", { name: "Search" }));
    expect(railModel.current.openCommandPalette).toHaveBeenCalled();

    fireEvent.click(railPage("Browser"));
    expect(railModel.current.openBrowserSurface).toHaveBeenCalled();

    fireEvent.click(railPage("Plugins"));
    expect(railModel.current.openAppPane).toHaveBeenCalledWith("extensions");

    fireEvent.click(railPage("Libraries"));
    expect(railModel.current.openAppPane).toHaveBeenCalledWith("agents");
  });

  it("gives the open Action Board its half of the rail without taking the Workspace or the chat away", () => {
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
    // The open window has its own half of the rail; the Workspace is one press away.
    expect(view.getByText("Action Board rail")).toBeTruthy();
    expect(view.getByRole("button", { name: "Settings" })).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Workspace" }));
    expect(layoutPort.current.openSurface).not.toHaveBeenCalled();
    fireEvent.click(railPage("Chat"));
    expect(railModel.current.focusActiveOrLatestChat).toHaveBeenCalledTimes(1);
    layoutPort.current = makeLayoutPort();
    view.rerender(<ProjectsRail railContract={railContract} />);
    expect(view.queryByText("Action Board rail")).toBeNull();
  });

  it("omits the optional board when the plugin has no contribution", () => {
    vi.mocked(extensions.listExtensionRailContributions).mockReturnValue([]);
    render(<ProjectsRail />);
    expect(railPage("Projects")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Action Board/ })).toBeNull();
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
