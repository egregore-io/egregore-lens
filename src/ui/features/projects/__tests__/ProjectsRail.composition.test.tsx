// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { WaitingAgentRequest } from "@/ports/attention";
import { registerWaitingAgentSource } from "@/stores/attention";
import { usePublishProjectsHomeCounts } from "@/ui/extensions/projects-dashboard/projectsHomeCounts";
import { Blocks } from "lucide-react";
import { ProjectsRail } from "../ProjectsRail";
import type { ProjectRailSlotContribution } from "../projectRailSlots";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol";
import {
  resetRailShellForTests,
  setRailDomain,
} from "@/stores/workbench/railShell";

const railModel = vi.hoisted(() => ({ current: null as any }));
const inlineSections = vi.hoisted(() => ({ current: [] as any[] }));
const layoutPort = vi.hoisted(() => ({ current: null as any }));

vi.mock("../rail/useProjectsRailModel", () => ({
  useProjectsRailModel: () => railModel.current,
}));

vi.mock("../projectRailSlots", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../projectRailSlots")>();
  return {
    ...actual,
    listInlineRailSections: () => inlineSections.current,
  };
});

vi.mock("@/stores/workbench/layout", () => ({
  useLayoutPort: () => layoutPort.current,
  useLayoutMax: () => ({ setSlotOpen: vi.fn() }),
}));

beforeEach(() => {
  railModel.current = makeRailModel();
  inlineSections.current = [inlineSection("home")];
  layoutPort.current = makeLayoutPort();
  resetRailShellForTests();
});

afterEach(cleanup);

// Collapsible-spine rail contract (Earl 2026-07-05,
// internal/design/left-rail-spine.html): permanent 46px icon spine + ONE
// domain panel. The old stacked band composition (nav tree + folds above the
// session sections) is gone.
describe("ProjectsRail collapsible-spine contract", () => {
  it("renders the spine plus the sessions panel by default", () => {
    const { container, getByTestId } = render(<ProjectsRail />);

    expect(getByTestId("rail-spine")).toBeTruthy();
    const panel = container.querySelector('[data-rail-domain="sessions"]');
    expect(panel).not.toBeNull();
    // Session sections live in the panel; the old nav folds do not.
    expect(container.textContent).toContain("New chat");
    expect(container.textContent).not.toContain("Open Extensions");
    expect(container.textContent).not.toContain("Back to chat");
  });

  it("labels the aggregate Projects sessions list as the recent five", () => {
    railModel.current = makeRailModel({
      sessionSectionSummary: "Recent 5 · 12 total",
    });
    const { container } = render(<ProjectsRail />);

    expect(container.textContent).toContain("Recent 5 · 12 total");
  });

  it("switches Projects Center to its searchable project index", () => {
    setRailDomain("extensions");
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

    expect(container.querySelector('[data-rail-domain="sessions"]')).not.toBeNull();
    fireEvent.click(getByRole("button", { name: "Projects Center" }));
    expect(railModel.current.openRailSurface).toHaveBeenCalledWith(
      "lens.projects", "projects-dashboard", {}, { chrome: "main", slot: "main", title: "Projects Center" },
    );
    const projectSearch = getByRole("searchbox", { name: "Search projects" });
    expect(projectSearch).toBeTruthy();
    expect(getByText("Egregore")).toBeTruthy();
    expect(getByRole("button", { name: "Egregore" }).getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-rail-band="sessions"]')).toBeNull();
    fireEvent.change(projectSearch, { target: { value: "missing" } });
    expect(queryByText("Egregore")).toBeNull();
    expect(getByText("No projects match.")).toBeTruthy();
    expect(container.querySelector('[data-rail-band="running-sessions"]')).toBeNull();
    expect(container.querySelector('[data-rail-band="pinned-sessions"]')).toBeNull();
  });

  it("seats one Projects icon with the queue total in the spine", () => {
    const shortcut = {
      Icon: Blocks,
      id: "extension:lens.projects:projects-dashboard",
      label: "Projects Center",
      ownerId: "lens.projects",
      ownerKind: "extension",
      surfaceId: "projects-dashboard",
    };
    railModel.current = makeRailModel({
      projectsHomeActive: true,
      surfaces: [shortcut],
      pinnedSurfaces: [shortcut],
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
    let pending: readonly WaitingAgentRequest[] = [{
      key: "offer", kind: "question", title: "Choose a format", openedAtMs: 1,
      agent: { name: "Ray", harnessLabel: "Codex" }, projectId: null,
      control: {
        id: "r", key: "offer", purpose: "elicitation_form", audience: "user", placement: "dock",
        targetId: "ray", sessionId: "s1", allowedActions: ["accept", "decline"],
        instructions: "Choose a format", metadata: {}, resolution: null, respond: vi.fn(),
      },
    }];
    let notify = () => {};
    const stop = registerWaitingAgentSource({
      getSnapshot: () => pending,
      subscribe(listener) { notify = listener; return () => {}; },
    });
    try {
      const { getByRole, rerender } = render(<><Counts count={3} /><ProjectsRail /></>);
      const icon = getByRole("button", { name: "Projects" });
      expect(icon.getAttribute("aria-description")).toBe("4 need you");
      expect(icon.querySelector(".lens-spine-needs-count")?.textContent).toBe("4");
      fireEvent.click(icon);
      expect(railModel.current.openRailSurface).toHaveBeenCalledWith(
        "lens.projects", "projects-dashboard", {}, { chrome: "main", slot: "main", title: "Projects Center" },
      );
      act(() => { pending = []; notify(); });
      expect(icon.querySelector(".lens-spine-needs-count")?.textContent).toBe("3");
      rerender(<><Counts count={0} /><ProjectsRail /></>);
      expect(icon.querySelector(".lens-spine-needs-count")).toBeNull();
    } finally {
      act(stop);
    }
  });

  it("spine icons swap the panel domain in place", () => {
    const { container, getByLabelText } = render(<ProjectsRail />);

    fireEvent.click(getByLabelText("Agents"));
    expect(container.querySelector('[data-rail-domain="agents"]')).not.toBeNull();
    expect(container.textContent).toContain("Profiles");
    expect(container.textContent).toContain("Scaffolds");

    fireEvent.click(getByLabelText("Extensions"));
    expect(
      container.querySelector('[data-rail-domain="extensions"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("Open Extensions");
    expect(container.querySelector('[data-rail-domain="agents"]')).toBeNull();
  });

  it("clicking the active domain icon collapses to spine-only, and back", () => {
    const { container, getByLabelText, getByTestId } = render(<ProjectsRail />);

    fireEvent.click(getByLabelText("Sessions"));
    expect(container.querySelector(".lens-rail-panel")).toBeNull();
    expect(getByTestId("rail-spine")).toBeTruthy();
    expect(
      container.querySelector('[data-rail-mode="spine"]'),
    ).not.toBeNull();

    fireEvent.click(getByLabelText("Sessions"));
    expect(container.querySelector('[data-rail-domain="sessions"]')).not.toBeNull();
  });

  it("collapse rail button toggles expanded and spine while keeping the spine visible (T-613)", () => {
    const { container, getByLabelText, getByTestId } = render(<ProjectsRail />);

    fireEvent.click(getByLabelText("Collapse rail"));
    expect(container.querySelector(".lens-rail-panel")).toBeNull();
    expect(getByTestId("rail-spine")).toBeTruthy();
    expect(layoutPort.current.closeRegion).not.toHaveBeenCalled();

    // Clicking the button again in spine mode expands back instead of hiding the spine.
    fireEvent.click(getByLabelText("Expand rail"));
    expect(container.querySelector('[data-rail-domain="sessions"]')).not.toBeNull();
    expect(layoutPort.current.closeRegion).not.toHaveBeenCalled();
  });

  it("agents panel rows open the app panes (setting, not inspecting)", () => {
    const { getByLabelText, getByText } = render(<ProjectsRail />);
    fireEvent.click(getByLabelText("Agents"));

    fireEvent.click(getByText("Profiles"));
    expect(railModel.current.openAppPane).toHaveBeenCalledWith("profiles");
    fireEvent.click(getByText("Scaffolds"));
    expect(railModel.current.openAppPane).toHaveBeenCalledWith("scaffolds");
    fireEvent.click(getByText("Open Agents"));
    expect(railModel.current.openAppPane).toHaveBeenCalledWith("agents");
  });

  it("extensions panel lists pinned + installed surfaces with pin toggles", () => {
    const { container, getByLabelText, getByText } = render(<ProjectsRail />);
    fireEvent.click(getByLabelText("Extensions"));

    expect(getByText("Projects Dashboard")).toBeTruthy();
    expect(getByText("Action Board")).toBeTruthy();
    const unpin = container.querySelector('[aria-label="Unpin extension"]');
    const pin = container.querySelector('[aria-label="Pin extension"]');
    expect(unpin).not.toBeNull();
    expect(pin).not.toBeNull();
    fireEvent.click(pin!);
    expect(railModel.current.toggleExtensionPin).toHaveBeenCalledWith(
      "extension:lens.action-board:action-board",
    );
  });

  it("follows an extension takeover into its rail panel — spine stays (no trap)", () => {
    railModel.current = makeRailModel({
      activeRailRender: () => <div data-testid="takeover-slot">Slot</div>,
      activeRailSlot: {
        activePane: {
          active: true,
          chrome: "main",
          extensionId: "lens.action-board",
          extensionSurfaceId: "action-board",
          id: "pane",
          kind: "extension",
          slot: "main",
          surfaceId: "action-board",
          title: "Action Board",
        },
        id: "extension:lens.action-board:rail",
        label: "Action Board",
        ownerId: "lens.action-board",
        ownerKind: "extension",
        Render: () => <div data-testid="takeover-slot">Slot</div>,
      } as ProjectRailSlotContribution,
    });

    const { container, getByTestId, getByLabelText } = render(<ProjectsRail />);

    expect(getByTestId("takeover-slot")).toBeTruthy();
    // The spine survives takeovers — every domain stays one click away.
    expect(getByTestId("rail-spine")).toBeTruthy();
    fireEvent.click(getByLabelText("Sessions"));
    expect(container.querySelector('[data-rail-domain="sessions"]')).not.toBeNull();
  });

  it("renders an extension's inline sections as its full domain panel", () => {
    railModel.current = makeRailModel();
    inlineSections.current = [inlineSection("home")];
    const { container, getByLabelText, getByText } = render(<ProjectsRail />);

    // Pin entry for lens.projects exists; nexus sections come from lens.nexus.
    // Point the domain at nexus via the extensions panel is indirect — instead
    // assert directly through the pinned-extension spine path.
    railModel.current = makeRailModel({
      pinnedSurfaces: [
        {
          Icon: Blocks,
          id: "extension:lens.nexus:nexus",
          label: "Nexus",
          ownerId: "lens.nexus",
          ownerKind: "extension",
          surfaceId: "nexus",
        },
      ],
    });
    cleanup();
    const second = render(<ProjectsRail />);
    fireEvent.click(second.getByLabelText("Nexus"));
    expect(railModel.current.openRailSurface).toHaveBeenCalledWith(
      "lens.nexus",
      "nexus",
    );
    expect(
      second.container.querySelector('[data-rail-domain="ext:lens.nexus"]'),
    ).not.toBeNull();
    expect(second.getByText("Nexus section")).toBeTruthy();
    void container;
    void getByLabelText;
    void getByText;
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
      Render: () => (
        <div>
          Nexus section
          <div style={{ minHeight: 10000 }}>Unbounded section {id}</div>
        </div>
      ),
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
    generatingNameIds: new Set<string>(),
    groupedSurfaces: [
      {
        Icon: Blocks,
        id: "extension:lens.action-board:action-board",
        label: "Action Board",
        ownerId: "lens.action-board",
        ownerKind: "extension",
        surfaceId: "action-board",
      },
    ],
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
    openRailSurface: vi.fn(),
    openSession: vi.fn(),
    openSessionSearch: vi.fn(),
    openSettingsPage: vi.fn(),
    pinnedOpen: true,
    pinnedSessions: [],
    pinnedSurfaces: [
      {
        Icon: Blocks,
        id: "extension:lens.projects:dashboard",
        label: "Projects Dashboard",
        ownerId: "lens.projects",
        ownerKind: "extension",
        surfaceId: "dashboard",
      },
    ],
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
    sessionsOpen: true,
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
