// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { Blocks } from "lucide-react";
import { readFileSync } from "node:fs";
import { ProjectsRail } from "../ProjectsRail";
import type { ProjectRailSlotContribution } from "../projectRailSlots";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol";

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
}));

beforeEach(() => {
  railModel.current = makeRailModel();
  inlineSections.current = [inlineSection("home")];
  layoutPort.current = makeLayoutPort();
});

afterEach(cleanup);

describe("ProjectsRail rail-composition contract", () => {
  it("renders standard rail bands in the canonical composition order", () => {
    const { container } = render(<ProjectsRail />);

    expect(railBands(container)).toEqual([
      "primary-nav",
      "pinned-surfaces",
      "extensions-group",
      "app-pages-group",
      "inline-extension-sections",
      "running-sessions",
      "pinned-sessions",
      "projects",
      "sessions",
      "settings-foot",
    ]);
    expect(
      container.querySelector(".lens-rail-inline-region"),
    ).not.toBeNull();
    expect(textOrder(container, "Nexus section", "No projects yet.")).toBeLessThan(0);
    expect(textOrder(container, "No projects yet.", "No sessions yet.")).toBeLessThan(0);
  });

  it("keeps semantic rail seats inside composition band wrappers", () => {
    const { container } = render(<ProjectsRail />);
    const root = container.querySelector(".lens-projects-rail");
    expect(root).not.toBeNull();

    const unseatedControls = Array.from(
      root!.querySelectorAll("button, [data-rail-inline-section]"),
    )
      .filter((node) => !node.closest("[data-rail-band]"))
      .map((node) => node.textContent?.trim() || node.getAttribute("aria-label"));

    expect(unseatedControls).toEqual([]);
  });

  it("bounds many inline sections without displacing projects and sessions", () => {
    inlineSections.current = Array.from({ length: 12 }, (_value, index) =>
      inlineSection(`section-${index}`),
    );

    const { container } = render(<ProjectsRail />);
    const inlineBand = railBand(container, "inline-extension-sections");
    const inlineRegion = inlineBand?.querySelector(".lens-rail-inline-region");

    expect(inlineRegion).not.toBeNull();
    expect(inlineRegion?.querySelectorAll("[data-rail-inline-section]")).toHaveLength(12);
    expect(inlineRegionCss()).toContain("overflow: hidden");
    expect(inlineRegionCss()).toContain("max-height: 58%");
    expect(railBand(container, "projects")).not.toBeNull();
    expect(railBand(container, "sessions")).not.toBeNull();
    expect(bandOrder(container, "inline-extension-sections")).toBeLessThan(
      bandOrder(container, "projects"),
    );
    expect(bandOrder(container, "projects")).toBeLessThan(
      bandOrder(container, "sessions"),
    );
  });

  it("renders only persistent new-chat plus the active rail slot during takeover", () => {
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

    const { container, getByTestId, queryByRole, rerender } = render(
      <ProjectsRail />,
    );

    expect(railBands(container)).toEqual(["primary-nav"]);
    expect(getByTestId("takeover-slot")).toBeTruthy();
    expect(queryByRole("button", { name: "Settings" })).toBeNull();

    railModel.current = makeRailModel();
    rerender(<ProjectsRail />);

    expect(railBands(container)).toEqual([
      "primary-nav",
      "pinned-surfaces",
      "extensions-group",
      "app-pages-group",
      "inline-extension-sections",
      "running-sessions",
      "pinned-sessions",
      "projects",
      "sessions",
      "settings-foot",
    ]);
  });
});

function railBands(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll("[data-rail-band]")).map(
    (node) => node.getAttribute("data-rail-band") ?? "",
  );
}

function railBand(container: HTMLElement, kind: string): HTMLElement | null {
  return container.querySelector(`[data-rail-band="${kind}"]`);
}

function bandOrder(container: HTMLElement, kind: string): number {
  return railBands(container).indexOf(kind);
}

function textOrder(container: HTMLElement, a: string, b: string): number {
  const text = container.textContent ?? "";
  return text.indexOf(a) - text.indexOf(b);
}

function inlineRegionCss(): string {
  const css = readFileSync(
    "src/ui/features/projects/projects-rail.css",
    "utf8",
  );
  return css.slice(
    css.indexOf(".lens-rail-inline-region"),
    css.indexOf(".lens-rail-inline-host"),
  );
}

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
    projectNameById: new Map<string, string>(),
    projects: [],
    projectsError: null,
    projectsOpen: true,
    ready: true,
    runningOpen: true,
    runningSessions: [],
    sessionPrompt: null,
    sessionSectionSessions: [],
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

function makeLayoutPort() {
  const state = {
    activeSurfaceId: "chat-main",
    regions: {
      main: { activeSurfaceId: "chat-main" },
    },
    surfaces: {
      "chat-main": {
        closePolicy: "locked",
        id: "chat-main",
        kind: "chat",
        regionAffinity: "main",
        title: "Chat",
      },
    },
  } as unknown as WorkbenchLayoutState;

  return {
    state,
    closeSurface: vi.fn(),
    openSurface: vi.fn(),
    replaceRegionSurface: vi.fn(),
  };
}
