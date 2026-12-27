// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render as mount, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WaitingAgentRequest } from "@/ports/attention";
import { BackendTimeoutError } from "@/lib/backendTimeout";

vi.mock("@/ports/usage/UsagePort", () => ({
  useUsage: () => ({ accounts: [], warn: 40, alert: 15, loading: false, error: null }),
}));

const commentPort = vi.hoisted(() => ({ current: null as unknown }));
const buildFeatures = vi.hoisted(() => ({ egregoreChatEnabled: true, paneSplittingEnabled: true }));
vi.mock("@/lib/buildFeatures", () => buildFeatures);
const waiting = vi.hoisted(() => ({ rows: [] as WaitingAgentRequest[] }));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => commentPort.current }));

const {
  mockGetProject,
  mockListSessions,
  mockListProjects,
  mockOpenSurface,
  mockTo,
  mockRecord,
  mockOpenExtensionSurface,
  mockUpdateParams,
  storageState,
  projectIntegrations,
  mockActionSourceRefresh,
  extensionRegistry,
  mockAddScopedRuntimeLink,
  mockRemoveScopedRuntimeLink,
  manager,
  runtimeStub,
  decisionsReader,
  mockLinkFolder,
  mockAddResource,
} = vi.hoisted(() => ({
  mockGetProject: vi.fn(),
  mockListSessions: vi.fn(),
  mockListProjects: vi.fn(),
  mockOpenSurface: vi.fn(),
  mockTo: vi.fn(),
  mockRecord: vi.fn(),
  mockOpenExtensionSurface: vi.fn(),
  mockUpdateParams: vi.fn(),
  storageState: new Map<string, unknown>(),
  projectIntegrations: [] as Array<Record<string, unknown>>,
  mockActionSourceRefresh: vi.fn(),
  extensionRegistry: {
    revision: 0,
    listeners: new Set<() => void>(),
  },
  mockAddScopedRuntimeLink: vi.fn(),
  mockRemoveScopedRuntimeLink: vi.fn(),
  manager: {
    get: vi.fn(async (project_id: string) => ({
      project_id, status: "unset", revision: 0, link_set: [] as string[], link: null,
      vacated_from_row_id: null as string | null,
    })),
    set: vi.fn(),
    clear: vi.fn(),
  },
  runtimeStub: { current: null as unknown },
  decisionsReader: { current: null as unknown },
  mockLinkFolder: vi.fn(),
  mockAddResource: vi.fn(),
}));

vi.mock("@/runtime", () => ({
  useLensRuntime: () => {
    runtimeStub.current ??= {
      sessions: { list: mockListSessions },
      projects: {
        list: (...args: unknown[]) => mockListProjects(...args),
        get: mockGetProject,
        addResource: mockAddResource,
        removeResource: vi.fn(),
        linkFolder: mockLinkFolder,
        addScopedRuntimeLink: mockAddScopedRuntimeLink,
        removeScopedRuntimeLink: mockRemoveScopedRuntimeLink,
        getManager: manager.get,
        setManager: manager.set,
        clearManager: manager.clear,
      },
      windows: { pickFolderPath: vi.fn(async () => undefined) },
    };
    return runtimeStub.current;
  },
  // The Action Board card view's detail reads through its store, which takes
  // the runtime when there is one.
  useLensRuntimeOptional: () => null,
  // No runtime is ever installed here: one visit (the board gesture intent reads it).
  lensRuntimeVisit: () => 0,
}));

vi.mock("@/ui/design/primitives", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/ui/design/primitives")>(),
  Input: React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>((props, ref) =>
    React.createElement("input", { ...props, ref }),
  ),
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  Identicon: ({ className }: { className?: string }) =>
    React.createElement("svg", { className, "aria-hidden": "true" }),
}));

const mockOpenTaskRail = vi.hoisted(() => vi.fn((ref: string, _replacing: string | null, _threadId?: string) => "task:" + ref));
vi.mock("@/ui/extensions/host", async (importOriginal) => {
  const React = await import("react");
  const original = await importOriginal<typeof import("@/ui/extensions/host")>();
  const { CommentThreads, DecisionDiscussion, PeekFor, TaskDiscussionMark, TaskDiscussionSummaries, useDecisionNoteSender } = original;
  const widgetExtension = {
    id: "lens.projects",
    name: "Projects",
    description: "",
    status: "installed",
    Icon: () => React.createElement("span"),
    chips: [],
    commands: [],
    dashboardWidgets: [],
    dockItems: [],
    modals: [],
    projectIntegrations: [],
    rail: [],
    surfaces: [],
    toasts: [],
    views: [],
    dispose: async () => {},
  };
  return {
    ...original,
    useWaitingAgentRequests: () => waiting.rows,
    // The Nerve Center tab's documents index and page (C-004): no documents,
    // and a page that is still loading.
    indexProjectDocs: vi.fn(async () => null),
    // Decision backlinks (A2, C-075): one page cites D-3.
    readProjectDecisionBacklinks: vi.fn(async (projectId: string) => ({
      project_id: projectId,
      backlinks: { "D-3": [{ kind: "docs", slug: "close-brief", title: "Close brief", path: "/n/close-brief.md", section: "briefs" }] },
    })),
    listProjectDocs: vi.fn(async () => ({ docs: [] })),
    readProjectDoc: vi.fn(() => new Promise(() => {})),
    getProjectPlanComments: vi.fn(() => new Promise(() => {})),
    // Board columns (kinds) are real: counts read what a column means.
    actionColumnsFor: original.actionColumnsFor,
    countedActionItems: original.countedActionItems,
    actionItemKind: original.actionItemKind,
    isActionItemDone: original.isActionItemDone,
    isActionItemOpen: original.isActionItemOpen,
    useActionColumns: original.useActionColumns,
    useActionColumnsRevision: original.useActionColumnsRevision,
    useActionColumnScopes: original.useActionColumnScopes,
    actionColumnsState: original.actionColumnsState,
    knownActionItemKind: original.knownActionItemKind,
    useOpenTaskTabOptional: original.useOpenTaskTabOptional,
    useOpenTaskTabReplacing: () => mockOpenTaskRail,
    ticketWaitsOnPerson: original.ticketWaitsOnPerson,
    entryAsksPerson: original.entryAsksPerson,
    projectActionables: original.projectActionables,
    currentActionItemsVisit: original.currentActionItemsVisit,
    projectIconForValue: original.projectIconForValue,
    formatWaited: original.formatWaited,
    isPersonAssignee: original.isPersonAssignee,
    PERSON_ASSIGNEES: original.PERSON_ASSIGNEES,
    openTicketAnywhere: original.openTicketAnywhere,
    registerTicketOpener: original.registerTicketOpener,
    useTaskDiscussionSummaryMap: original.useTaskDiscussionSummaryMap,
    useTaskDiscussionUnread: original.useTaskDiscussionUnread,
    listProjectActivity: vi.fn(async () => ({
      items: [],
      has_more: false,
      next_cursor: null,
      actors: [],
      kinds: [],
    })),
    refreshActionColumns: original.refreshActionColumns,
    ACTION_COLUMN_COLOURS: original.ACTION_COLUMN_COLOURS,
    ACTION_COLUMN_KIND_LABEL: original.ACTION_COLUMN_KIND_LABEL,
    ACTION_COLUMN_KINDS: original.ACTION_COLUMN_KINDS,
    actionColumnOf: original.actionColumnOf,
    builtInActionColumns: original.builtInActionColumns,
    firstActionColumnOfKind: original.firstActionColumnOfKind,
    isActionItemDropped: original.isActionItemDropped,
    __actionColumnsTest: original.__actionColumnsTest,
    // The board gesture intent and dispatch are real (board feature successor).
    BoardGestureRefused: original.BoardGestureRefused,
    NO_DONE_COLUMN: original.NO_DONE_COLUMN,
    boardIntentCurrent: original.boardIntentCurrent,
    captureBoardIntent: original.captureBoardIntent,
    dispatchBoardGesture: original.dispatchBoardGesture,
    doneColumnOf: original.doneColumnOf,
    reportBoardGesture: original.reportBoardGesture,
    CommentThreads,
    DecisionDiscussion,
    TaskDiscussionMark,
    TaskDiscussionSummaries,
    PeekFor,
    ProjectReferenceScope: original.ProjectReferenceScope,
    AgentLaneOpened: original.AgentLaneOpened,
    useDecisionNoteSender,
    PROJECT_CODING_WORKBENCH_VIEW_ID: "coding",
    createExtensionStorage: () => ({
      readJson: (_key: string, fallback: unknown) =>
        storageState.has(_key) ? storageState.get(_key) : fallback,
      writeJson: (_key: string, value: unknown) => {
        storageState.set(_key, value);
      },
      // The Action Board card view's detail reads its own keys.
      readText: (key: string) => storageState.has(key) ? JSON.stringify(storageState.get(key)) : null,
      writeText: () => undefined,
      remove: () => undefined,
      subscribe: () => () => undefined,
    }),
    ensureProjectConciergeSession: vi.fn(async () => null),
    enterProjectCodingMode: vi.fn(async () => null),
    getProject: mockGetProject,
    listActionItems: vi.fn(async () => ({ items: [] })),
    listProjectDashboardWidgets: () => [
      {
        extension: widgetExtension,
        widget: {
          id: "projects",
          title: "Projects",
          defaultSpan: "half",
          Icon: () => React.createElement("span"),
          Render: ({ onOpenProject }: { onOpenProject: (projectId: string) => void }) =>
            React.createElement(
              "button",
              {
                type: "button",
                "data-testid": "project-tile",
                onClick: () => onOpenProject("project-1"),
              },
              "Open project",
            ),
        },
      },
    ],
    listRegisteredProjectIntegrations: () => projectIntegrations,
    listProjects: mockListProjects,
    openProjectWorkspaceFolder: vi.fn(async () => null),
    pickFolderPath: vi.fn(async () => null),
    projectGitChanges: vi.fn(async () => ({ clean: true, files: [] })),
    projectStatusDigest: vi.fn(async () => null),
    readProjectDashboardLayout: vi.fn(async () => ({ content: null, path: "" })),
    registeredExtensionsRevision: () => extensionRegistry.revision,
    registeredExtensionIsDisabled: () => false,
    requestFleetChatWindow: vi.fn(async () => null),
    subscribeRegisteredExtensions: (listener: () => void) => {
      extensionRegistry.listeners.add(listener);
      return () => extensionRegistry.listeners.delete(listener);
    },
    updateProject: vi.fn(async () => null),
    useNavigation: () => ({
      to: mockTo,
      record: mockRecord,
      back: vi.fn(),
      forward: vi.fn(),
      reconcile: vi.fn(),
      canGoBack: false,
      canGoForward: false,
      marketplaceNav: { activePage: null, canGoBack: false, canGoForward: false },
    }),
    useOpenExtensionSurface: () => mockOpenExtensionSurface,
    useOpenTiledExtensionSurface: () => mockOpenExtensionSurface,
    useOpenDecisionsReader: () => decisionsReader.current,
    useDecisionWriter: () => null,
    useProjectCommentDelivery: () => null,
    surfaceUserActionError: vi.fn(),
    writeProjectDashboardLayout: vi.fn(async () => null),
  };
});

import {
  pickFolderPath,
  listProjectDocs,
  projectGitChanges,
  projectStatusDigest,
  readProjectDashboardLayout,
} from "@/ui/extensions/host";
import { extensionSubViewFor, requestExtensionSubView } from "@/ui/extensions/host";
import { ProjectsDashboardSurface } from "./ProjectsDashboardSurface";
import { DEFAULT_APPEARANCE, defaultWidgets } from "./projectAppearance";
import { registerProjectDashboardWidgets } from "./ProjectDashboardWidgets";
import { ActionBoardRail } from "../action-board/ActionBoardRail";

/**
 * "Agents and channels" lives in the Projects bar and is off the Overview by
 * default; these tests cover the widget's wiring when a person adds it back
 * (as stored by the Add widget tray). The default is tested on its own.
 */
// Tests of the optional widget editor enter it through its control. A
// restored pre-theme preference must never choose the initial screen.
let inspectWidgets = false;
function render(ui: React.ReactElement) {
  const view = mount(ui);
  const choose = () => {
    if (!inspectWidgets) return;
    const trigger = view.container.querySelector<HTMLButtonElement>(".lens-overview-layout-toggle");
    if (trigger?.textContent?.trim() === "Widget layout") fireEvent.click(trigger);
  };
  choose();
  return { ...view, rerender(next: React.ReactElement) { view.rerender(next); choose(); } };
}

function seedAgentsWidgetAdded() {
  for (const id of ["project-1", "project-2"]) storageState.set(`overview:shown:v1:${id}`, ["agents"]);
}

describe("ProjectsDashboardSurface navigation", () => {
  afterEach(() => {
    cleanup();
    buildFeatures.egregoreChatEnabled = true;
  });

  beforeEach(() => {
    mockGetProject.mockReset();
    mockGetProject.mockResolvedValue(null);
    mockListSessions.mockReset().mockRejectedValue(new Error("Session roster unavailable"));
    mockListProjects.mockReset();
    mockListProjects.mockResolvedValue({
      projects: [
        {
          id: "project-1",
          name: "Egregore",
          session_count: 8,
          created_at: 1,
          updated_at: 10,
        },
      ],
    });
    mockOpenSurface.mockReset();
    mockTo.mockReset();
    mockUpdateParams.mockReset();
    mockActionSourceRefresh.mockReset();
    extensionRegistry.revision = 0;
    extensionRegistry.listeners.clear();
    storageState.clear();
    inspectWidgets = true;
    seedAgentsWidgetAdded();
    projectIntegrations.splice(0);
    decisionsReader.current = null;
    commentPort.current = null;
    mockLinkFolder.mockReset();
    mockAddResource.mockReset();
  });

  it("shows Overview first and Action Board next; the Overview gives the Action Board the main area and Agents and channels the rail, with Metrics folded in", async () => {
    mockGetProject.mockResolvedValue({
      project: {
        id: "project-1",
        name: "Egregore",
        color: "#6ee7b7",
        purpose: "Runtime work",
        description: "",
        trust_policy: { default_resource_trust: "trusted" },
      },
      resources: [],
      runtime_links: [],
      sessions: [
        {
          id: "s1",
          title: "Session",
          provider: "test",
          scaffolds: [],
          created_at: 1,
          updated_at: 2,
          is_current: false,
          total_tokens: 999,
        },
      ],
    });
    for (const [id, title, contract, pluginId] of [
      ["action-board", "Action Board", "lens.project-action-board", "lens.action-board"],
      ["nexus", "Agents and channels", "lens.project-nexus", "lens.nexus"],
    ] as const) {
      projectIntegrations.push({
        extension: { id: pluginId },
        integration: {
          id,
          title,
          contract,
          version: 1,
          goToLabel: id === "nexus" ? "Open" : "Go to Action Board",
          Render: ({ mode }: { mode: string }) =>
            React.createElement("div", null, `${id}:${mode}`),
          open: () => ({ extensionId: pluginId, surfaceId: id, params: {} }),
        },
      });
    }
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId: "project-1" },
            session: { available: false },
          },
          params: { projectId: "project-1" },
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />,
    );

    const overviewTab = await screen.findByRole("tab", { name: "Overview" });
    const boardTab = screen.getByRole("tab", { name: "Action Board" });
    expect(screen.queryByRole("tab", { name: "Metrics" })).toBeNull();
    expect(overviewTab.getAttribute("tabindex")).toBe("0");
    expect(boardTab.getAttribute("tabindex")).toBe("-1");
    fireEvent.keyDown(overviewTab, { key: "End" });
    const endTab = screen.getByRole("tab", { name: /comment threads/i });
    expect(document.activeElement).toBe(endTab);
    fireEvent.keyDown(endTab, { key: "ArrowLeft" });
    const jobs = screen.getByRole("tab", { name: "Jobs" });
    expect(document.activeElement).toBe(jobs);
    expect(jobs.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(jobs, { key: "ArrowLeft" });
    expect(boardTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(boardTab);
    fireEvent.click(overviewTab);
    fireEvent.click(screen.getByRole("button", { name: "Widget layout" }));
    // The layout fixes each form: the board is the main area, the agents a compact rail widget.
    expect(screen.queryByRole("button", { name: /^(Expand|Collapse) / })).toBeNull();
    const board = screen.getByRole("region", { name: "Action Board" });
    const agents = screen.getByRole("region", { name: "Agents and channels" });
    expect(within(board).getByText("action-board:expanded")).toBeTruthy();
    expect(within(agents).getByText("nexus:summary")).toBeTruthy();
    const open = within(agents).getByRole("button", { name: "Open Agents and channels" });
    expect(open.title).toBe("Open Agents and channels");
    expect(open.textContent).toBe("");
    expect(open.querySelector("svg")).toBeTruthy();
    for (const region of [board, agents]) {
      expect(region.querySelector("header")?.classList.contains("lens-projects-widget-head")).toBe(true);
      expect(region.querySelector("h2")?.classList.contains("lens-projects-widget-title")).toBe(true);
    }
    expect(board.closest("[data-slot]")?.getAttribute("data-slot")).toBe("main");
    expect(agents.closest("[data-slot]")?.getAttribute("data-slot")).toBe("rail");
    // Metrics is part of the Overview (ruling 8): in this widget layout, its
    // widget; at a glance, a folded section (tested below).
    const metrics = screen.getByRole("region", { name: "Metrics" });
    expect(metrics.textContent).not.toContain("999");
    expect(screen.queryByText("action-board:summary")).toBeNull();
  });

  it("adds Decisions as the third project tab, with the open count on the tab; its panel there and in the Overview's rail, from one owner", async () => {
    mockGetProject.mockResolvedValue({
      project: {
        id: "project-1",
        name: "Egregore",
        color: "",
        purpose: "",
        description: "",
        trust_policy: { default_resource_trust: "trusted" },
      },
      resources: [],
      runtime_links: [],
      sessions: [],
    });
    decisionsReader.current = vi.fn();
    const owners: unknown[] = [];
    const decision = {
      id: "d1",
      ref: "D-3",
      project_id: "project-1",
      track_id: null,
      title: "Ship the rail fix?",
      context: "",
      area: "",
      options: [{ key: "a", label: "Ship now", description: "" }],
      recommended_key: "a",
      recommendation: "",
      state: "open",
      origin: "local_user",
      asked_by: { type: "user", id: "user", label: "User" },
      answer: null,
      revision: 1,
      created_at: 1,
      updated_at: 1,
      decided_at: null,
    };
    projectIntegrations.push({
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board",
        title: "Action Board",
        contract: "lens.project-action-board",
        version: 1,
        goToLabel: "Go to Action Board",
        Render: () => React.createElement("div", null, "board"),
        open: () => ({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} }),
        decisions: {
          subscribe: (owner: unknown) => {
            owners.push(owner);
            return () => undefined;
          },
          getSnapshot: (owner: unknown) => ({ owner, state: "current", decisions: [decision], openTotal: 3, readAt: 1 }),
          refresh: vi.fn(),
        },
      },
    });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId: "project-1" },
            session: { available: false },
          },
          params: { projectId: "project-1" },
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />,
    );
    const tabs = await screen.findAllByRole("tab");
    expect(tabs.map((tab) => tab.getAttribute("data-project-dashboard-tab"))).toEqual([
      "overview", "nerve-center", "action-board", "jobs", "threads",
      "decisions", "needs-you", "coding-files", "roles",
    ]);
    // The count is read while the tab is not selected, through the same owner.
    const decisionsTab = screen.getByRole("tab", { name: "Decisions, 3 open" });
    expect(decisionsTab.textContent).toBe("Decisions3");
    expect(owners).toHaveLength(1);
    // On the Overview the open decisions are Actionables rows (one "needs you");
    // the decisions panel is off the Overview by default.
    expect(await screen.findByRole("button", { name: /^Open D-3 Ship the rail fix\?: decide$/ })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Open decisions" })).toBeNull();
    const tasksTab = screen.getByRole("tab", { name: "Action Board" });
    fireEvent.click(tasksTab);
    fireEvent.click(decisionsTab);
    expect(decisionsTab.getAttribute("aria-selected")).toBe("true");
    expect(decisionsTab.getAttribute("data-secondary")).toBe("true");
    const panel = screen.getByRole("tabpanel");
    expect(panel.getAttribute("aria-labelledby")).toBe("project-dashboard-tab-decisions");
    expect(screen.getByRole("region", { name: "Waiting on you" }).closest("[data-slot]")).toBeNull();
    expect(screen.getByRole("article", { name: "D-3 Ship the rail fix?" })).toBeTruthy();
    expect(screen.queryByText("NOW")).toBeNull();
    expect(owners).toHaveLength(1);
    fireEvent.keyDown(decisionsTab, { key: "Home" });
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("region", { name: "Open decisions" })).toBeNull();
    expect(owners).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole("tab", { name: "Overview" }), { key: "ArrowLeft" });
    for (const name of [/comment threads/i, "Jobs", "Action Board", "Nerve Center", "Overview"]) {
      const tab = screen.getByRole("tab", { name });
      expect(tab.getAttribute("aria-selected")).toBe("true");
      fireEvent.keyDown(tab, { key: "ArrowLeft" });
    }
    expect(screen.getByRole("tab", { name: /comment threads/i }).getAttribute("aria-selected")).toBe("true");
  });

  // A decision reference (D-3 clicked in a chat or a document) opens this
  // project's Decisions tab and lands on that decision.
  // Under StrictMode React runs mount effects twice (the tab reset runs again
  // after the landing); found by hand in the review copy, opening the page from
  // a channel landed on Overview.
  it.each([["once", false], ["when mount effects run twice (StrictMode)", true]] as const)("a decision reference opens the Decisions tab and lands on that decision, %s", async (_label, strict) => {
    mockGetProject.mockResolvedValue({
      project: { id: "project-1", name: "Egregore", color: "", purpose: "", description: "", trust_policy: { default_resource_trust: "trusted" } },
      resources: [],
      runtime_links: [],
      sessions: [],
    });
    decisionsReader.current = vi.fn();
    const decision = {
      id: "d1", ref: "D-3", project_id: "project-1", track_id: null, title: "Ship the rail fix?", context: "", area: "",
      options: [{ key: "a", label: "Ship now", description: "" }], recommended_key: "a", recommendation: "", state: "open",
      origin: "local_user", asked_by: { type: "user", id: "user", label: "User" }, answer: null, revision: 1,
      created_at: 1, updated_at: 1, decided_at: null,
    };
    projectIntegrations.push({
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board", title: "Action Board", contract: "lens.project-action-board", version: 1, goToLabel: "Go to Action Board",
        Render: () => React.createElement("div", null, "board"),
        open: () => ({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} }),
        decisions: {
          subscribe: () => () => undefined,
          getSnapshot: (owner: unknown) => ({ owner, state: "current", decisions: [decision], openTotal: 1, readAt: 1 }),
          refresh: vi.fn(),
        },
      },
    });
    const scrolled = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrolled;
    try {
      const params = { projectId: "project-1", tab: "decisions", decision: "d1", decisionRef: "D-3", landing: 1 };
      const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
      const surface = (
        <Surface
          contract={{
            actions: { updateParams: mockUpdateParams },
            bus: { subscribe: vi.fn(() => vi.fn()) },
            capabilities: {
              layout: { available: true, openSurface: mockOpenSurface },
              project: { available: true, projectId: "project-1" },
              session: { available: false },
            },
            params,
          } as any}
          extension={{ id: "lens.projects" } as any}
          pane={{ params } as any}
          updateParams={mockUpdateParams}
        />
      );
      render(strict ? <React.StrictMode>{surface}</React.StrictMode> : surface);
      await waitFor(() => expect(screen.getByRole("tab", { name: "Decisions, 1 open" }).getAttribute("aria-selected")).toBe("true"));
      const card = await screen.findByRole("article", { name: "D-3 Ship the rail fix?" });
      await waitFor(() => expect(card.getAttribute("data-reference-landed")).toBe("true"));
      expect(scrolled).toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  // Reviewer hold R4: a decision the page could not find is dropped: after
  // its tries, on a project switch and on leaving the Decisions tab; it never
  // lands later on another project's decision of the same alias.
  describe("an unresolved decision landing", () => {
    const decisionRow = (id: string, ref: string, projectId: string) => ({
      id, ref, project_id: projectId, track_id: null, title: `Question ${ref}?`, context: "", area: "",
      options: [{ key: "a", label: "Yes", description: "" }], recommended_key: "a", recommendation: "", state: "open",
      origin: "local_user", asked_by: { type: "user", id: "user", label: "User" }, answer: null, revision: 1,
      created_at: 1, updated_at: 1, decided_at: null,
    });
    const list = { current: [] as ReturnType<typeof decisionRow>[] };
    const listeners = new Set<() => void>();
    const sleep = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
    const notify = () => act(() => { for (const listener of listeners) listener(); });
    let scrolled = vi.fn<(arg?: boolean | ScrollIntoViewOptions) => void>();
    let original: typeof Element.prototype.scrollIntoView;

    beforeEach(() => {
      mockGetProject.mockImplementation(async (id: string) => ({
        project: { id, name: id, color: "", purpose: "", description: "", trust_policy: { default_resource_trust: "trusted" } },
        resources: [], runtime_links: [], sessions: [],
      }));
      decisionsReader.current = vi.fn();
      listeners.clear();
      projectIntegrations.push({
        extension: { id: "lens.action-board" },
        integration: {
          id: "action-board", title: "Action Board", contract: "lens.project-action-board", version: 1, goToLabel: "Go to Action Board",
          Render: () => React.createElement("div", null, "board"),
          open: () => ({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} }),
          decisions: {
            subscribe: (_owner: unknown, listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
            getSnapshot: (owner: unknown) => ({ owner, state: "current", decisions: list.current, openTotal: list.current.length, readAt: 1 }),
            refresh: vi.fn(),
          },
        },
      });
      scrolled = vi.fn<(arg?: boolean | ScrollIntoViewOptions) => void>();
      original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = scrolled;
    });
    afterEach(() => {
      Element.prototype.scrollIntoView = original;
    });

    const page = (projectId: string, params: Record<string, unknown>) => {
      const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
      return (
        <Surface
          contract={{
            actions: { updateParams: mockUpdateParams },
            bus: { subscribe: vi.fn(() => vi.fn()) },
            capabilities: {
              layout: { available: true, openSurface: mockOpenSurface },
              project: { available: true, projectId },
              session: { available: false },
            },
            params: { projectId, ...params },
          } as any}
          extension={{ id: "lens.projects" } as any}
          pane={{ params: { projectId, ...params } } as any}
          updateParams={mockUpdateParams}
        />
      );
    };
    const landing = (ref: string) => ({ tab: "decisions", decision: "x", decisionRef: ref, landing: 1 });
    const decisionsTab = () => screen.getByRole("tab", { name: /^Decisions/ });

    it("is dropped after its tries: the decision arriving later is not landed on", async () => {
      list.current = [decisionRow("d3", "D-3", "project-1")];
      render(page("project-1", landing("D-9")));
      await waitFor(() => expect(decisionsTab().getAttribute("aria-selected")).toBe("true"));
      await sleep(3500);
      list.current = [decisionRow("d3", "D-3", "project-1"), decisionRow("d9", "D-9", "project-1")];
      await notify();
      const card = await screen.findByRole("article", { name: "D-9 Question D-9?" });
      await sleep(400);
      expect(card.getAttribute("data-reference-landed")).toBeNull();
      expect(scrolled).not.toHaveBeenCalled();
    }, 15_000);

    it("is dropped on a project switch: another project's decision of the same alias is not landed on", async () => {
      list.current = [decisionRow("d3", "D-3", "project-1")];
      const view = render(page("project-1", landing("D-4")));
      await waitFor(() => expect(decisionsTab().getAttribute("aria-selected")).toBe("true"));
      list.current = [decisionRow("p2-d4", "D-4", "project-2")];
      view.rerender(page("project-2", {}));
      await waitFor(() => expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true"));
      fireEvent.click(decisionsTab());
      const card = await screen.findByRole("article", { name: "D-4 Question D-4?" });
      await sleep(400);
      expect(card.getAttribute("data-reference-landed")).toBeNull();
      expect(scrolled).not.toHaveBeenCalled();
    }, 15_000);

    it("is dropped on leaving the Decisions tab", async () => {
      list.current = [decisionRow("d3", "D-3", "project-1")];
      render(page("project-1", landing("D-9")));
      await waitFor(() => expect(decisionsTab().getAttribute("aria-selected")).toBe("true"));
      fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
      list.current = [decisionRow("d3", "D-3", "project-1"), decisionRow("d9", "D-9", "project-1")];
      await notify();
      fireEvent.click(decisionsTab());
      const card = await screen.findByRole("article", { name: "D-9 Question D-9?" });
      await sleep(400);
      expect(card.getAttribute("data-reference-landed")).toBeNull();
      expect(scrolled).not.toHaveBeenCalled();
    }, 15_000);
  });

  it("counts project comment threads, filters by state, and opens the selected discussion on its task", async () => {
    const { EMPTY_DRAFT } = await import("../action-board/actionBoardModel");
    const { ActionBoardProjectView } = await import("../action-board/ActionBoardSurface");
    const { listActionItems } = await import("@/ui/extensions/host");
    const items = [
      { id: "a1", ref: "T-2", title: "Release notes", egregoreProjectId: "project-1" },
      { id: "a2", ref: "T-113", title: "Ship it", egregoreProjectId: "project-1" },
      { id: "other", ref: "T-99", title: "Moved task", egregoreProjectId: "project-2" },
    ].map(item => ({ ...EMPTY_DRAFT, ...item, createdAt: 1, updatedAt: 1, metadata: {} }));
    storageState.set("items:cache:v2", items);
    vi.mocked(listActionItems).mockResolvedValueOnce({ items });
    const now = Date.now();
    const user = { kind: "user", label: "User" };
    const agent = { kind: "agent", label: "Triage", id: "triage" };
    const summaries = [
      { taskId: "a1", threadId: "history", state: "open", count: 1, createdAt: 10,
        latest: { id: "asked", author: user, preview: "Please check", createdAt: now - 7_200_000 } },
      { taskId: "a2", threadId: "previous", state: "closed", count: 8, createdAt: 30,
        latest: { id: "done", author: agent, preview: "Shipped", createdAt: now - 60_000 } },
      { taskId: "other", threadId: "moved", state: "open", count: 0, createdAt: now, latest: null },
      { taskId: "a2", threadId: "target", state: "open", count: 2, createdAt: 5,
        latest: { id: "reply", author: agent, preview: "Ready to ship?", createdAt: now - 300_000 } },
    ];
    let finishTaskRead!: (rows: typeof items) => void;
    const pendingTasks = new Promise<typeof items>(resolve => { finishTaskRead = resolve; });
    const listTaskCommentThreads = vi.fn(async () => summaries);
    const listeners = new Set<(event: { subjectKind: string; change: string }) => void>();
    commentPort.current = {
      listTaskCommentThreads,
      listEntries: async (threadId: string) => ({ threadId, entries: [], olderEntries: null }),
      subscribe: (listener: (event: { subjectKind: string; change: string }) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      listRecipients: async () => [],
      listThreads: async () => ({
        threads: summaries.filter(row => row.taskId === "a2").map((row, i) => ({
          thread: { id: row.threadId, alias: `TH-${i + 1}`, entryCount: row.count, createdAt: row.createdAt,
            state: row.state, closedAt: row.state === "closed" ? now : null, title: null, subjectAlias: "T-113" },
          entries: [{ id: row.latest!.id, alias: `TH-${i + 1}#1`, threadId: row.threadId, number: 1, author: row.latest!.author,
            body: row.latest!.preview, provenance: "script", createdAt: row.latest!.createdAt, delivery: [] }],
          olderEntries: null,
        })), olderThreads: null,
      }),
    };
    projectIntegrations.push({
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board", contract: "lens.project-action-board", version: 1, title: "Action Board",
        goToLabel: "Go to Action Board", Render: () => null, open: vi.fn(),
        actionItems: { getSnapshot: () => [], subscribe: () => () => {}, refresh: () => pendingTasks },
        ProjectView: ActionBoardProjectView,
      },
    });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(<Surface contract={{
      actions: { updateParams: mockUpdateParams }, bus: { subscribe: () => () => {} },
      capabilities: { layout: { available: true, openSurface: mockOpenSurface },
        project: { available: true, projectId: "project-1" }, session: { available: false } },
    }} extension={{ id: "lens.projects" }} pane={{ params: {} }} updateParams={mockUpdateParams} />);
    const loadingTab = screen.getByRole("tab", { name: /comment threads/i });
    fireEvent.click(loadingTab);
    expect(loadingTab.textContent).toBe("Threads?");
    expect(screen.getByText("Loading comment threads…")).toBeTruthy();
    await act(async () => finishTaskRead(items));
    const tab = await screen.findByRole("tab", { name: /comment threads.*2 open/i });
    expect(tab.textContent).toBe("Threads2");
    expect(tab.querySelector(".lens-projects-tab-count")).toBeTruthy();
    fireEvent.click(tab);
    const list = () => within(screen.getByRole("list", { name: "Project comment threads" }));
    const rows = () => list().getAllByRole("listitem");
    expect(rows().map(row => row.querySelector(".lens-projects-comment-title")?.textContent)).toEqual(["Ship it", "Release notes"]);
    expect(list().queryByText("Moved task")).toBeNull();
    expect(rows()[0].textContent).toContain("T-113");
    expect(rows()[0].textContent).toContain("Ready to ship?");
    expect(rows()[0].querySelector("time")?.textContent).toBe("5m");
    expect(rows()[0].querySelector("[data-avatar=identicon]")).toBeTruthy();
    expect(within(rows()[0]).getByRole("img", { name: /2 messages.*waiting on you/i }).dataset.turn).toBe("you");
    expect(rows()[1].querySelector("[data-avatar=user]")).toBeTruthy();
    expect(within(rows()[1]).getByRole("img").dataset.turn).toBe("agent");
    expect(screen.getByRole("button", { name: "Open" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Closed" }));
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain("Shipped");
    expect(within(rows()[0]).getByRole("img").getAttribute("aria-label")).not.toMatch(/waiting on you/i);
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(rows()).toHaveLength(3);
    expect(tab.textContent).toBe("Threads2");
    // A row expands in place, on the Threads tab, at its own thread.
    fireEvent.click(within(rows()[1]).getByRole("button", { name: "T-113 Ship it" }));
    expect(tab.getAttribute("aria-selected")).toBe("true");
    const panel = screen.getByRole("region", { name: "T-113 Ship it" });
    const inPlace = await within(panel).findByRole("article", { name: "Comment thread TH-2" });
    expect(inPlace.querySelector(".lens-comments-preview")).toBeNull();
    expect(inPlace.querySelector(".lens-comments-entries")).toBeTruthy();
    expect(rows()[1].querySelector(".lens-projects-comment-preview")?.textContent).toContain("Ready to ship?");
    expect(within(panel).getByRole("article", { name: "Comment thread TH-1" }).querySelector("details")?.open).toBe(false);
    // The task reference still opens the task on its board, at that thread.
    fireEvent.click(within(rows()[1]).getByRole("button", { name: "Open T-113 Ship it" }));
    expect(screen.getByRole("tab", { name: "Action Board" }).getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(mockOpenTaskRail.mock.calls.at(-1)).toMatchObject({ 0: "T-113", 2: "target" }));
    expect(screen.queryByRole("region", { name: "Ship it" })).toBeNull();
    expect(listTaskCommentThreads).toHaveBeenCalledWith(["a1", "a2"]);
    fireEvent.click(tab);
    listTaskCommentThreads.mockResolvedValue(summaries.map(row => ({ ...row, state: "closed" })));
    act(() => listeners.forEach(notify => notify({ subjectKind: "task", change: "closed" })));
    const empty = await screen.findByText("No open comment threads.");
    expect(empty.classList.contains("lens-projects-home-empty")).toBe(true);
    expect(tab.textContent).toBe("Threads0");
  });

  it("shows the Action Board's own project view in the Action Board tab, and Go to Action Board selects that tab", async () => {
    mockGetProject.mockResolvedValue({
      project: {
        id: "project-1",
        name: "Egregore",
        color: "",
        purpose: "",
        description: "",
        trust_policy: { default_resource_trust: "trusted" },
      },
      resources: [],
      runtime_links: [],
      sessions: [],
    });
    const open = vi.fn(() => ({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} }));
    projectIntegrations.push({
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board",
        title: "Action Board",
        contract: "lens.project-action-board",
        version: 1,
        goToLabel: "Go to Action Board",
        Render: ({ onSelect }: { onSelect: (id: string) => void }) =>
          React.createElement("button", { type: "button", onClick: () => onSelect("a1") }, "select a1"),
        open,
        ProjectView: ({ projectId, projectName, openItemId }: { projectId: string; projectName: string; openItemId?: string | null }) =>
          React.createElement("div", { "data-testid": "board-view" }, `board:${projectId}:${projectName}:${openItemId ?? ""}`),
      },
    });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    const projectView = (params: Record<string, unknown>) => (
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId: "project-1" },
            session: { available: false },
          },
          params,
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />
    );
    const { rerender, unmount } = render(projectView({ projectId: "project-1" }));
    const boardTab = await screen.findByRole("tab", { name: "Action Board" });
    expect(screen.queryByTestId("board-view")).toBeNull();
    await screen.findByRole("heading", { level: 1, name: "Egregore" });
    fireEvent.click(screen.getByRole("button", { name: "select a1" }));
    fireEvent.click(screen.getByRole("button", { name: "Go to Action Board" }));
    expect(boardTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("board-view").textContent).toBe("board:project-1:Egregore:a1");
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe("project-dashboard-tab-action-board");
    expect(open).not.toHaveBeenCalled();
    expect(mockTo).not.toHaveBeenCalled();
    // Opening the tab directly shows the project's board with nothing preselected.
    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    fireEvent.click(boardTab);
    expect(screen.getByTestId("board-view").textContent).toBe("board:project-1:Egregore:");

    rerender(projectView({ projectId: "project-1", tab: "action-board", taskId: "a2", landing: 1 }));
    await waitFor(() => expect(screen.getByTestId("board-view").textContent).toBe("board:project-1:Egregore:a2"));
    rerender(projectView({ projectId: "project-1", tab: "action-board", decisionRef: "D-8", landing: 2 }));
    await waitFor(() => expect(mockOpenExtensionSurface).toHaveBeenCalledWith("lens.action-board", "action-board-decision", { decisionRef: "D-8" }));
    expect(boardTab.getAttribute("aria-selected")).toBe("true");

    unmount();
    render(<React.StrictMode>{projectView({ projectId: "project-1", tab: "action-board", taskId: "a3", landing: 3 })}</React.StrictMode>);
    await waitFor(() => expect(screen.getByTestId("board-view").textContent).toBe("board:project-1:Egregore:a3"));
  });

  it("shows a tab after Threads for an integration declaring projectTab and mounts Render in expanded mode", async () => {
    const link = {
      id: "link-1",
      project_id: "project-1",
      kind: "nexus-agent",
      source: "http://127.0.0.1:7777",
      target_id: "a_mel",
      role: "related",
      created_at: 1,
      updated_at: 1,
      metadata: { label: "mel" },
      provider_id: "lens.nexus",
      integration_id: "nexus",
    };
    mockGetProject.mockResolvedValue({
      project: {
        id: "project-1",
        name: "Egregore",
        color: "",
        purpose: "",
        description: "",
        trust_policy: { default_resource_trust: "trusted" },
      },
      resources: [],
      runtime_links: [link],
      sessions: [],
    });
    const open = vi.fn(() => ({ status: "opened" as const, surfaceId: "nexus-side-chat" }));
    projectIntegrations.push({
      extension: { id: "lens.nexus" },
      integration: {
        id: "nexus",
        title: "Agents and channels",
        contract: "lens.project-nexus",
        version: 1,
        goToLabel: "Open",
        projectTab: { label: "Nexus" },
        Render: ({ mode, projectId, runtimeLinks, onSelect }: any) =>
          React.createElement(
            "div",
            { "data-testid": `nexus-render-${mode}` },
            `${mode}:${projectId}:${runtimeLinks.length}`,
            React.createElement("button", { type: "button", onClick: () => onSelect("link-1") }, "open mel"),
          ),
        open,
      },
    });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId: "project-1" },
            session: { available: false },
          },
          params: { projectId: "project-1" },
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />,
    );
    await screen.findByRole("heading", { level: 1, name: "Egregore" });
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.getAttribute("data-project-dashboard-tab"))).toEqual([
      "overview", "nerve-center", "action-board", "jobs", "threads",
      "decisions", "needs-you", "coding-files", "roles",
      "integration:lens.nexus:nexus",
    ]);
    const jobsTab = screen.getByRole("tab", { name: "Jobs" });
    const dock = jobsTab.closest(".pc-dock");
    fireEvent.click(jobsTab);
    const jobsPanel = screen.getByTestId("nexus-render-expanded");
    expect(jobsPanel.textContent).toContain("expanded:project-1:1");
    expect(jobsPanel.closest("[data-jobs-layout]")?.getAttribute("data-jobs-layout")).toBe("comfortable");
    fireEvent.click(screen.getByRole("tab", { name: "Action Board" }));
    expect(screen.queryByTestId("nexus-render-expanded")).toBeNull();
    expect(document.querySelector("[data-board-layout]")?.getAttribute("data-board-layout")).toBe("comfortable");
    expect(jobsTab.closest(".pc-dock")).toBe(dock);
    const nexusTab = screen.getByRole("tab", { name: "Nexus" });
    fireEvent.click(nexusTab);
    expect(nexusTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("nexus-render-expanded").textContent).toContain("expanded:project-1:1");
    fireEvent.click(within(screen.getByTestId("nexus-render-expanded")).getByRole("button", { name: "open mel" }));
    expect(open).toHaveBeenCalledWith({
      projectId: "project-1",
      selectedId: "link-1",
      runtimeLinks: [link],
    });
    expect(mockTo).not.toHaveBeenCalled();
  });

  it("shows a live count badge on a projectTab integration when its badge count is positive and hides it at zero", async () => {
    let count: number | null = 2;
    const listeners = new Set<() => void>();
    mockGetProject.mockResolvedValue({
      project: {
        id: "project-1",
        name: "Egregore",
        color: "",
        purpose: "",
        description: "",
        trust_policy: { default_resource_trust: "trusted" },
      },
      resources: [],
      runtime_links: [],
      sessions: [],
    });
    projectIntegrations.push({
      extension: { id: "lens.activity" },
      integration: {
        id: "changes",
        title: "Changes",
        contract: "lens.project-changes",
        version: 1,
        goToLabel: "Open changes",
        projectTab: { label: "Changes" },
        projectTabBadge: {
          getCount: () => count,
          subscribe: (_projectId: string, listener: () => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        Render: () => React.createElement("div", { "data-testid": "changes-render" }, "Changes"),
        open: () => null,
      },
    });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId: "project-1" },
            session: { available: false },
          },
          params: { projectId: "project-1" },
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />,
    );
    await screen.findByRole("heading", { level: 1, name: "Egregore" });
    const changesTab = screen.getByRole("tab", { name: "Changes, 2" });
    expect(changesTab.querySelector(".lens-projects-tab-count")?.textContent).toBe("2");

    act(() => {
      count = 0;
      for (const listener of listeners) listener();
    });
    const updatedTab = screen.getByRole("tab", { name: "Changes" });
    expect(updatedTab.querySelector(".lens-projects-tab-count")).toBeNull();
  });

  it("stays on Overview when a plugin projectTab unregisters and later re-registers (N1)", async () => {
    mockGetProject.mockResolvedValue({
      project: {
        id: "project-1",
        name: "Egregore",
        color: "",
        purpose: "",
        description: "",
        trust_policy: { default_resource_trust: "trusted" },
      },
      resources: [],
      runtime_links: [],
      sessions: [],
    });
    const nexusIntegration = {
      extension: { id: "lens.nexus" },
      integration: {
        id: "nexus",
        title: "Agents and channels",
        contract: "lens.project-nexus",
        version: 1,
        goToLabel: "Open",
        projectTab: { label: "Nexus" },
        Render: () => React.createElement("div", { "data-testid": "nexus-tab-body" }, "hub"),
        open: vi.fn(),
      },
    };
    projectIntegrations.push(nexusIntegration);
    const notifyRegistry = () => {
      extensionRegistry.revision += 1;
      for (const listener of extensionRegistry.listeners) listener();
    };
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId: "project-1" },
            session: { available: false },
          },
          params: { projectId: "project-1" },
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />,
    );
    await screen.findByRole("heading", { level: 1, name: "Egregore" });
    fireEvent.click(screen.getByRole("tab", { name: "Nexus" }));
    expect(screen.getByRole("tab", { name: "Nexus" }).getAttribute("aria-selected")).toBe("true");

    act(() => {
      projectIntegrations.splice(0);
      notifyRegistry();
    });
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");

    act(() => {
      projectIntegrations.push(nexusIntegration);
      notifyRegistry();
    });
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Nexus" }).getAttribute("aria-selected")).toBe("false");
  });

  it("never flashes the previous project's tab or selectedId on the first render after switching projects (N2)", async () => {
    const link1 = {
      id: "link-1",
      project_id: "project-1",
      kind: "nexus-agent",
      source: "http://127.0.0.1:7777",
      target_id: "a_mel",
      role: "related",
      created_at: 1,
      updated_at: 1,
      metadata: { label: "mel" },
      provider_id: "lens.nexus",
      integration_id: "nexus",
    };
    mockGetProject.mockImplementation(async (id: string) => ({
      project: {
        id,
        name: id === "project-1" ? "Project One" : "Project Two",
        color: "",
        purpose: "",
        description: "",
        trust_policy: { default_resource_trust: "trusted" },
      },
      resources: [],
      runtime_links: id === "project-1" ? [link1] : [],
      sessions: [],
    }));
    const seen: Array<{ mode: string; projectId: string; selectedId: string | null }> = [];
    projectIntegrations.push({
      extension: { id: "lens.nexus" },
      integration: {
        id: "nexus",
        title: "Agents and channels",
        contract: "lens.project-nexus",
        version: 1,
        goToLabel: "Open",
        projectTab: { label: "Nexus" },
        Render: ({ mode, projectId, selectedId, onSelect }: any) => {
          seen.push({ mode, projectId, selectedId });
          return React.createElement(
            "button",
            { type: "button", onClick: () => onSelect("link-1") },
            `${mode}:${projectId}:${selectedId ?? "none"}`,
          );
        },
        open: vi.fn(() => ({ status: "opened" as const, surfaceId: "nexus-side-chat" })),
      },
    });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    const makeProps = (projectId: string) => ({
      contract: {
        actions: { updateParams: mockUpdateParams },
        bus: { subscribe: vi.fn(() => vi.fn()) },
        capabilities: {
          layout: { available: true, openSurface: mockOpenSurface },
          project: { available: true, projectId },
          session: { available: false },
        },
        params: { projectId },
      } as any,
      extension: { id: "lens.projects" } as any,
      pane: { params: { projectId } } as any,
      updateParams: mockUpdateParams,
    });
    const { rerender } = render(<Surface {...makeProps("project-1")} />);
    await screen.findByRole("heading", { level: 1, name: "Project One" });
    fireEvent.click(screen.getByRole("tab", { name: "Nexus" }));
    fireEvent.click(screen.getByRole("button", { name: /expanded:project-1:/ }));
    expect(seen.some((entry) => entry.mode === "expanded" && entry.projectId === "project-1" && entry.selectedId === "link-1")).toBe(true);

    seen.length = 0;
    rerender(<Surface {...makeProps("project-2")} />);
    await screen.findByRole("heading", { level: 1, name: "Project Two" });
    expect(seen.filter((entry) => entry.projectId === "project-2" && entry.selectedId === "link-1")).toEqual([]);
    expect(seen.filter((entry) => entry.mode === "expanded" && entry.projectId === "project-2")).toEqual([]);
  });

  it("opens a row of the Overview's Action Board list as its selection, never in place; Go to Action Board then opens that task in the tab", async () => {
    mockGetProject.mockResolvedValue({
      project: {
        id: "project-1",
        name: "Egregore",
        color: "",
        purpose: "",
        description: "",
        trust_policy: { default_resource_trust: "trusted" },
      },
      resources: [],
      runtime_links: [],
      sessions: [],
    });
    const { ActionBoardProjectIntegrationView } = await import("../action-board/ActionBoardProjectIntegration");
    const { EMPTY_DRAFT } = await import("../action-board/actionBoardModel");
    const { resetProjectTabBoardScopesForTest } = await import("../action-board/actionBoardStore");
    resetProjectTabBoardScopesForTest();
    const items = [
      { ...EMPTY_DRAFT, id: "a1", title: "Wire it", egregoreProjectId: "project-1", createdAt: 1, updatedAt: 3, metadata: {} },
      { ...EMPTY_DRAFT, id: "a2", title: "Ship it", egregoreProjectId: "project-1", createdAt: 1, updatedAt: 2, metadata: {} },
    ];
    const open = vi.fn(() => ({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} }));
    projectIntegrations.push({
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board",
        title: "Action Board",
        contract: "lens.project-action-board",
        version: 1,
        goToLabel: "Go to Action Board",
        // The real Action Board card view, given its items (no store read).
        Render: (props: Record<string, unknown>) =>
          React.createElement(ActionBoardProjectIntegrationView as React.ComponentType<any>, { ...props, items }),
        open,
        ProjectView: ({ projectId, projectName, openItemId }: { projectId: string; projectName: string; openItemId?: string | null }) =>
          React.createElement("div", { "data-testid": "board-view" }, `board:${projectId}:${projectName}:${openItemId ?? ""}`),
      },
    });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId: "project-1" },
            session: { available: false },
          },
          params: { projectId: "project-1" },
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />,
    );
    await screen.findByRole("heading", { level: 1, name: "Egregore" });
    const overviewTab = screen.getByRole("tab", { name: "Overview" });
    const row = await screen.findByRole("button", { name: "Open Ship it" });
    fireEvent.click(row);
    // The ticket opens in the right rail; the row stays a
    // row, outlined: the Overview stays, nothing expands, nothing navigates.
    expect(overviewTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByTestId("board-view")).toBeNull();
    expect(screen.queryByRole("region", { name: "Ship it" })).toBeNull();
    expect(row.getAttribute("data-selected")).toBe("true");
    expect(open).not.toHaveBeenCalled();
    expect(mockTo).not.toHaveBeenCalled();
    // Go to Action Board opens the same task in the tab.
    fireEvent.click(screen.getByRole("button", { name: "Go to Action Board" }));
    expect(screen.getByRole("tab", { name: "Action Board" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("board-view").textContent).toBe("board:project-1:Egregore:a2");
    expect(mockTo).not.toHaveBeenCalled();
    // Returning to the widget inspection retains the open ticket.
    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    fireEvent.click(screen.getByRole("button", { name: "Widget layout" }));
    expect((await screen.findByRole("button", { name: "Open Ship it" })).getAttribute("data-selected")).toBe("true");
  });

  it("shows an unknown count on the Decisions tab when decisions are unavailable", async () => {
    mockGetProject.mockResolvedValue(null);
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId: "project-1" },
            session: { available: false },
          },
          params: { projectId: "project-1" },
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />,
    );
    const tab = await screen.findByRole("tab", { name: "Decisions, open count unknown" });
    expect(tab.textContent).toBe("Decisions?");
    fireEvent.click(tab);
    expect(screen.getByRole("alert").textContent).toContain("Decisions are not available in this window.");
  });

  it("lists linked folders only in the Folders widget, with its count, and links through the host only (no folder strip)", async () => {
    const workspace = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({
      id,
      project_id: "project-1",
      kind,
      label: id,
      uri: `file:///home/u/${id}`,
      path: `/home/u/${id}`,
      external_source: null,
      external_id: null,
      role: "supporting",
      trust_level: "ask",
      created_at: 1,
      updated_at: 1,
      metadata: {},
      ...extra,
    });
    const detail = {
      project: {
        id: "project-1",
        name: "Egregore",
        color: "",
        purpose: "",
        description: "",
        trust_policy: { default_resource_trust: "ask" },
      },
      resources: [workspace("lens", "repo"), workspace("notes", "folder"), workspace("nerve", "folder", { role: "internal" })],
      runtime_links: [],
      sessions: [],
    };
    mockGetProject.mockResolvedValue(detail);
    mockLinkFolder.mockResolvedValue({ status: "linked", resource: workspace("egregore", "repo"), detail });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId: "project-1" },
            session: { available: false },
          },
          params: { projectId: "project-1" },
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />,
    );
    const disclosure = screen.queryByText("Folders", { selector: "summary" });
    if (disclosure) fireEvent.click(disclosure);
    const repos = await screen.findByRole("region", { name: "Folders" });
    await waitFor(() => expect(within(repos).getByRole("img", { name: "2 linked" }).textContent).toBe("2"));
    const rows = within(repos).getAllByRole("listitem").map((row) => row.textContent ?? "");
    expect(rows).toEqual([expect.stringContaining("lens"), expect.stringContaining("notes")]);
    expect(within(repos).getByRole("img", { name: "Repository" })).toBeTruthy();
    expect(repos.textContent).not.toContain("nerve");
    // The folder strip under the header is gone: the Folders widget is the one place.
    expect(document.querySelector(".lens-projects-repo-strip")).toBeNull();
    expect(screen.queryByRole("button", { name: "+ attach folder" })).toBeNull();

    const reads = mockGetProject.mock.calls.length;
    fireEvent.click(within(repos).getByRole("button", { name: "Link folder" }));
    const input = within(repos).getByRole("textbox", { name: "Folder path" });
    fireEvent.change(input, { target: { value: "/home/u/Projects/egregore" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(mockLinkFolder).toHaveBeenCalledWith("project-1", "/home/u/Projects/egregore"));
    await waitFor(() => expect(mockGetProject.mock.calls.length).toBeGreaterThan(reads));

    // Attaching a folder by the native picker is the widget's Link folder, Browse.
    vi.mocked(pickFolderPath).mockResolvedValueOnce("/home/u/picked");
    await waitFor(() => expect(within(repos).getByRole("button", { name: "Link folder" })).toBeTruthy());
    fireEvent.click(within(repos).getByRole("button", { name: "Link folder" }));
    fireEvent.click(within(repos).getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(mockLinkFolder).toHaveBeenCalledWith("project-1", "/home/u/picked"));
    // The host decides repo or folder: nothing here runs git or writes a resource directly.
    expect(projectGitChanges).not.toHaveBeenCalled();
    expect(mockAddResource).not.toHaveBeenCalled();
  });

  // C-028/C-037 (iteration 6): the folder is one Open folder icon; its path is never shown or copied here.
  it("shows the nerve center folder as one Open folder icon, never its path", async () => {
    const root = "/home/u/.local/state/lens-projects-dev/projects/00000000000000000000000000000001";
    vi.mocked(readProjectDashboardLayout).mockResolvedValueOnce({ content: null, path: `${root}/ui/dashboard.json` } as never);
    mockGetProject.mockResolvedValue(null);
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId: "project-1" },
            session: { available: false },
          },
          params: { projectId: "project-1" },
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />,
    );
    fireEvent.click(await screen.findByRole("tab", { name: "Nerve Center" }));
    const row = await screen.findByRole("group", { name: "Nerve center folder" });
    const open = within(row).getByRole("button", { name: "Open folder" });
    expect(screen.getAllByRole("button", { name: /Open folder/ })).toEqual([open]);
    expect(open.getAttribute("title")).toBe("Shared by the fleet and every session's .internal");
    expect(row.textContent).not.toContain(root);
    expect(screen.queryByRole("button", { name: "Copy nerve center path" })).toBeNull();
  });

  describe("the Overview's widgets", () => {
    const project = {
      id: "project-1",
      name: "Nexus",
      color: "",
      purpose: "Agent message bus",
      description: "",
      trust_policy: { default_resource_trust: "trusted" },
    };
    // Counts, the full activity reader and Metrics require a saved arrangement.
    const arrangedProject = {
      ...project,
      metadata: { appearance: {
        ...DEFAULT_APPEARANCE,
        control: { ...DEFAULT_APPEARANCE.control, widgets: defaultWidgets("horizon") },
      } },
    };
    const session = (id: string, patch: Record<string, unknown> = {}) => ({
      id,
      title: id,
      provider: "test",
      scaffolds: [],
      created_at: 1,
      updated_at: Date.now() - 5 * 60_000,
      is_current: false,
      project_id: "project-1",
      ...patch,
    });
    const digest = (patch: Record<string, unknown> = {}) => ({
      project_id: "project-1",
      project_name: "Nexus",
      summary: "0 running · 10 open actions · 0 draft plans",
      running_sessions: 0,
      idle_sessions: 0,
      open_actions: 10,
      in_progress_actions: 0,
      waiting_on_user: 0,
      draft_plans: 0,
      open_plan_comments: 0,
      updated_at: 1,
      sessions: [],
      actions: [],
      docs: [],
      ...patch,
    });

    function projectSurface(projectId = "project-1") {
      const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
      return (
        <Surface
          contract={{
            actions: { updateParams: mockUpdateParams },
            bus: { subscribe: vi.fn(() => vi.fn()) },
            capabilities: {
              layout: { available: true, openSurface: mockOpenSurface },
              project: { available: true, projectId },
              session: { available: false },
            },
            params: { projectId },
          } as any}
          extension={{ id: "lens.projects" } as any}
          pane={{ params: { projectId } } as any}
          updateParams={mockUpdateParams}
        />
      );
    }

    const renderProject = () => render(projectSurface());

    it("resolves the selected tab over the current project's defaults and clears both on project switch", async () => {
      const appearance = {
        ...DEFAULT_APPEARANCE,
        defaults: { accent: "Blue", finish: "Glass" },
        threads: { ...DEFAULT_APPEARANCE.threads, finish: "Outline" },
      };
      mockGetProject.mockImplementation(async (id: string) => ({
        project: { ...project, id, metadata: id === project.id ? { appearance } : {} },
        resources: [], runtime_links: [], sessions: [],
      }));
      const view = renderProject();
      const theme = () => {
        const { pcAccent, pcFinish } = screen.getByRole("tabpanel").dataset;
        return [pcAccent, pcFinish];
      };
      await waitFor(() => expect(theme()).toEqual(["Blue", "Glass"]));
      fireEvent.click(screen.getByRole("tab", { name: /comment threads/i }));
      await waitFor(() => expect(theme()).toEqual(["Blue", "Outline"]));
      view.rerender(projectSurface("project-2"));
      await waitFor(() => expect(theme()).toEqual(["Default", "Solid"]));
    });

    it.each(["glance", "widgets"])("hides native chat in the Nexus %s overview and project actions", async layout => {
      buildFeatures.egregoreChatEnabled = false;
      inspectWidgets = layout === "widgets";
      const sessions = [session("local", { agent_name: "Local worker", is_running: true })];
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions });
      mockListSessions.mockResolvedValue({ sessions });
      renderProject();
      if (inspectWidgets) await screen.findByRole("heading", { name: "Nexus", level: 1 });
      else await screen.findByText("Nexus", { selector: ".pc-horizon .eyebrow span" });
      expect(screen.queryAllByRole("button", { name: /New session|Local worker/ })).toHaveLength(0);
      const more = () => fireEvent.keyDown(screen.getByRole("button", { name: "More project actions" }), { key: "Enter" });
      if (inspectWidgets) {
        more();
        const menu = await screen.findByRole("menu");
        expect(within(menu).queryByRole("menuitem", { name: /New session|Concierge/ })).toBeNull();
        fireEvent.keyDown(menu, { key: "Escape" });
      } else {
        expect(screen.queryByRole("button", { name: "More project actions" })).toBeNull();
      }
      fireEvent.click(screen.getByRole("tab", { name: /comment threads/i }));
      more();
      const actions = within(await screen.findByRole("menu"));
      expect(actions.getAllByRole("menuitem").map(row => row.textContent)).toEqual([
        "Documents", "Coding mode", "Projects Center", "Edit",
      ]);
    });

    it("keeps Fleet and the project board available without native chat in Nexus", () => {
      buildFeatures.egregoreChatEnabled = false;
      const register = vi.fn();
      registerProjectDashboardWidgets({ dashboardWidgets: { register } } as never);
      const widgets = register.mock.calls.map(([widget]) => widget.id);
      expect(widgets).toContain("fleet");
      expect(widgets).not.toContain("sessions");
      render(<ActionBoardRail
        activePane={{ params: {} } as never}
        contribution={{ id: "action-board-rail" } as never}
        contract={{ capabilities: { project: { available: true, projects: [project] } } } as never}
        extension={{ id: "lens.action-board" } as never}
      />);
      expect(screen.getByRole("button", { name: "Nexus" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "New chat in Nexus" })).toBeNull();
    });

    it("shows real Overview actions in the project’s Deco layout", async () => {
      inspectWidgets = false;
      const themed = { ...project, metadata: { appearance: { ...DEFAULT_APPEARANCE, defaults: { design: "deco" } } } };
      mockGetProject.mockResolvedValue({ project: themed, resources: [], runtime_links: [], sessions: [] });
      const { container } = renderProject();
      await waitFor(() => expect(container.querySelector(".overview-dial")).toBeTruthy());
      expect(container.querySelector('[data-project-dashboard-tab="overview"] span')?.textContent).toBe("Overview");
      const overview = within(container.querySelector<HTMLElement>(".overview-dial")!);
      expect(overview.getByRole("region", { name: /on the way$/ })).toBeTruthy();
      fireEvent.click(overview.getByRole("button", { name: "View queue" }));
      expect(screen.getByRole("tab", { name: "Action Board" }).getAttribute("aria-selected")).toBe("true");
    });

    it("ends Horizon with a text-only footer and no legacy dashboard disclosure", async () => {
      inspectWidgets = false;
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      const { container } = renderProject();
      const footer = (await screen.findByText(/^Nexus · /, { selector: "footer span" })).closest("footer")!;
      expect(footer.parentElement?.lastElementChild).toBe(footer);
      expect(footer.querySelector("button, a, summary, details, [role=button], [tabindex]")).toBeNull();
      expect(container.querySelector("details.pc-project-details, .lens-projects-hero, [data-arranged]")).toBeNull();
      expect(screen.queryByLabelText("Project details")).toBeNull();
      expect(screen.queryByRole("group", { name: "Project counts" })).toBeNull();
      for (const name of ["Working now", "Trackers", "Project metrics", "Active work & tracks", "Activity"]) {
        expect(screen.queryByRole("region", { name })).toBeNull();
      }
      const horizon = within(container.querySelector<HTMLElement>(".pc-horizon")!);
      for (const name of [/^Current work/, /^Activity/, /^Linked agents/]) {
        expect(horizon.getByRole("heading", { name })).toBeTruthy();
      }
      expect(screen.getByText("Folders", { selector: "summary" })).toBeTruthy();
      fireEvent.click(screen.getByRole("tab", { name: "Action Board" }));
      expect(screen.getByRole("tab", { name: "Action Board" }).getAttribute("aria-selected")).toBe("true");
    });

    it("shows counts and the full activity reader in the saved widget order", async () => {
      inspectWidgets = false;
      mockGetProject.mockResolvedValue({ project: arrangedProject, resources: [], runtime_links: [], sessions: [] });
      renderProject();
      const tiles = await screen.findByRole("group", { name: "Project counts" });
      expect([...tiles.querySelectorAll(".lens-glance-tile-label")].map((label) => label.textContent)).toEqual([
        "Active agents", "Open tickets", "In review", "Context health",
      ]);
      const order = ["Project counts", "Needs you", "Folders", "Project metrics", "Active work & tracks", "Activity"].map(
        (name) => (name === "Project counts" ? tiles : screen.getByRole("region", { name })),
      );
      for (let index = 1; index < order.length; index++) {
        expect(order[index - 1]!.compareDocumentPosition(order[index]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
      // Working now folds into Active agents; Trackers live on the Nerve Center tab.
      expect(screen.queryByRole("region", { name: "Working now" })).toBeNull();
      expect(screen.queryByRole("region", { name: "Trackers" })).toBeNull();
      // Activity is folded and opens to the live feed (Key pressed).
      const activity = within(screen.getByRole("region", { name: "Activity" }));
      const fold = activity.getByRole("button", { name: /^Activity/ });
      expect(fold.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(fold);
      expect(screen.getByRole("button", { name: "Key" }).getAttribute("aria-pressed")).toBe("true");
    });

    it("links typed and browsed folders to the selected project from the default Overview", async () => {
      inspectWidgets = false;
      const makeFolder = (id: string, projectId: string, path: string) => ({
        id, project_id: projectId, kind: "folder", label: id, path,
        role: "supporting", trust_level: "ask", metadata: {},
      });
      const resources: ReturnType<typeof makeFolder>[] = [];
      const detail = () => ({
        project: { ...project, id: "project-2" },
        resources: [...resources],
        runtime_links: [],
        sessions: [],
      });
      mockGetProject.mockImplementation(async () => detail());
      mockLinkFolder.mockImplementation(async (id: string, path: string) => {
        const resource = makeFolder(path.split("/").at(-1) ?? "", id, path);
        resources.push(resource);
        return { status: "linked", resource, detail: detail() };
      });
      vi.mocked(pickFolderPath).mockResolvedValueOnce("/home/u/browsed-folder");
      render(projectSurface("project-2"));

      expect(screen.getByRole("button", { name: "Widget layout" })).toBeTruthy();
      fireEvent.click(screen.getByText("Folders", { selector: "summary" }));
      const folders = within(await screen.findByRole("region", { name: "Folders" }));
      const emptyLink = folders.getByRole("button", { name: "Link folder" });
      expect(emptyLink.textContent).toBe("Link folder");
      fireEvent.click(emptyLink);
      const input = folders.getByRole("textbox", { name: "Folder path" });
      fireEvent.change(input, { target: { value: "/home/u/typed-folder" } });
      fireEvent.submit(input.closest("form")!);
      expect(await folders.findByText("typed-folder")).toBeTruthy();

      fireEvent.click(folders.getByRole("button", { name: "Link folder" }));
      fireEvent.click(folders.getByRole("button", { name: "Browse…" }));
      expect(await folders.findByText("browsed-folder")).toBeTruthy();
      expect(mockLinkFolder.mock.calls).toEqual([
        ["project-2", "/home/u/typed-folder"],
        ["project-2", "/home/u/browsed-folder"],
      ]);
      expect(mockAddResource).not.toHaveBeenCalled();
    });

    it("uses the live local turn in both counts, retires it on refresh and rejects earlier project visits", async () => {
      inspectWidgets = false;
      mockGetProject.mockImplementation(async (id: string) => ({ project: { ...arrangedProject, id }, resources: [], runtime_links: [], sessions: [] }));
      const local = session("local", { agent_name: "Ace", is_running: true, active_task_id: "send:current", awaiting_assistant: true });
      mockListSessions.mockResolvedValueOnce({ sessions: [local, { ...local, id: "archived", archived_at: 9 }, { ...local, id: "other", project_id: "project-2" }] });
      const view = renderProject();
      await screen.findByRole("group", { name: "Project counts" });
      const counts = () => within(screen.getByRole("group", { name: "Project counts" }));
      // Working now is folded into the Active agents tile (names under the count).
      const workers = () => within(screen.getByRole("group", { name: "Project counts" }));
      expect(await counts().findByLabelText("1 agents active")).toBeTruthy();
      fireEvent.click(workers().getByRole("button", { name: /Ace/ }));
      expect(mockTo).toHaveBeenLastCalledWith({ kind: "session", sessionId: "local" });
      expect(mockListSessions).toHaveBeenCalledWith({ fallback: false });
      const rosterReads = mockListSessions.mock.calls.length;
      const detailReads = mockGetProject.mock.calls.length;
      act(() => window.dispatchEvent(new CustomEvent("lens:sessions-refresh", { detail: { id: "other", turn_changed: true } })));
      expect(mockListSessions).toHaveBeenCalledTimes(rosterReads);
      expect(counts().getByLabelText("1 agents active")).toBeTruthy();

      let finish!: (rows: unknown) => void;
      mockListSessions.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      act(() => window.dispatchEvent(new CustomEvent("lens:sessions-refresh", { detail: { id: "local", turn_changed: true } })));
      expect(counts().getByLabelText("active agents unavailable")).toBeTruthy();
      expect(workers().queryByRole("button", { name: /Ace/ })).toBeNull();
      expect(mockGetProject).toHaveBeenCalledTimes(detailReads);

      mockListSessions.mockResolvedValueOnce({ sessions: [] }).mockRejectedValueOnce(new Error("lost runtime"));
      view.rerender(projectSurface("project-2"));
      await screen.findByRole("group", { name: "Project counts" });
      expect(await counts().findByLabelText("0 agents active")).toBeTruthy();
      view.rerender(projectSurface("project-1"));
      await act(async () => finish({ sessions: [local] }));
      await screen.findByRole("group", { name: "Project counts" });
      expect(counts().getByLabelText("active agents unavailable")).toBeTruthy();
      expect(workers().queryByRole("button", { name: /Ace/ })).toBeNull();
      mockListSessions.mockResolvedValueOnce({ sessions: [{ ...local, is_running: false, active_task_id: null }] });
      act(() => window.dispatchEvent(new CustomEvent("lens:sessions-refresh")));
      // Developer now waits on Operator: not working, but still named with the waiting dot (Visitor, 2 Dec)
      // and, since gate 2 fix 2, counted as an active agent like the bar's Fleet shows her.
      expect(await counts().findByLabelText("1 agents active")).toBeTruthy();
      expect(workers().getByLabelText("waiting on you")).toBeTruthy();
    });

    it("retires the Overview's ticket counts when its board snapshot becomes stale", async () => {
      inspectWidgets = false;
      mockGetProject.mockResolvedValue({ project: arrangedProject, resources: [], runtime_links: [], sessions: [] });
      const actions = [{ id: "ticket", title: "Investigate", status: "blocked", description: "", egregoreProjectId: project.id,
        assignee: { id: "", type: "user" }, metadata: {}, updatedAt: 1 }];
      let stale = false;
      let notify: (() => void) | undefined;
      projectIntegrations.push(actionBoardIntegration({
        getSnapshot: () => actions, refresh: async () => actions,
        subscribe: (listener: () => void) => { notify = listener; return () => {}; },
        readStatus: () => stale ? { state: "stale", error: "Failed" } : { state: "current" },
      }));
      renderProject();
      const counts = within(await screen.findByRole("group", { name: "Project counts" }));
      expect(await counts.findByLabelText("1 blocked")).toBeTruthy();
      act(() => { stale = true; notify?.(); });
      expect(counts.getByLabelText("blocked unavailable")).toBeTruthy();
    });

    it("keeps Horizon and workspace navigation on phone without changing the desktop preference", async () => {
      inspectWidgets = false;
      storageState.set("overview:layout:v1", "widgets");
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      projectIntegrations.push({
        extension: { id: "lens.nexus" },
        integration: {
          id: "nexus", title: "Agents and channels", contract: "lens.project-nexus", version: 1,
          projectTab: { label: "Agents" }, goToLabel: "Open",
          projectManagerDeclaration: { kinds: ["nexus-agent"], capture: () => null },
          Render: () => null, open: vi.fn(),
        },
      });
      document.documentElement.setAttribute("data-lens-mobile", "true");
      vi.stubGlobal("matchMedia", () => ({ matches: true }));
      try {
        renderProject();
        const overview = within(await screen.findByRole("region", { name: "Overview" }));
        expect(overview.queryByRole("tab")).toBeNull();
        expect(screen.queryByRole("tab", { name: "Agents" })).toBeNull();
        expect(screen.getByRole("tab", { name: "Action Board" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Project settings" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Themes" })).toBeNull();
        for (const name of [/^Current work/, /^Activity/, /^Linked agents/, /^Tracked tickets/])
          expect(overview.getByRole("heading", { name })).toBeTruthy();
        const menu = () => {
          const trigger = screen.getByRole("button", { name: "Create in Nexus" });
          fireEvent.click(trigger);
          return within(trigger.closest("details")!);
        };
        const actions = menu();
        expect(actions.getByRole("button", { name: "Launch agent" })).toBeTruthy();
        expect(actions.getByRole("button", { name: "Link existing" })).toBeTruthy();
        fireEvent.click(actions.getByRole("button", { name: "Recent reports" }));
        expect(await within(await screen.findByRole("region", { name: "Recent reports" })).findByText("No saved reports.")).toBeTruthy();
        fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
        fireEvent.click(menu().getByRole("button", { name: "Coding/Files" }));
        expect(await screen.findByText("Linked folders")).toBeTruthy();
        expect(storageState.get("overview:layout:v1")).toBe("widgets");
      } finally {
        document.documentElement.removeAttribute("data-lens-mobile");
        vi.unstubAllGlobals();
      }
    });

    it("ignores legacy widgets on desktop entry and keeps explicit inspection local to this visit", async () => {
      inspectWidgets = false;
      storageState.set("overview:layout:v1", "widgets");
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      const view = renderProject();
      expect(await screen.findByRole("heading", { name: /^Current work/ })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Edit widgets" })).toBeNull();
      fireEvent.click(await screen.findByRole("button", { name: "Widget layout" }));
      expect(await screen.findByRole("button", { name: "Edit widgets" })).toBeTruthy();
      expect(storageState.get("overview:layout:v1")).toBe("widgets");
      fireEvent.click(screen.getByRole("button", { name: "At a glance" }));
      expect(await screen.findByRole("heading", { name: /^Current work/ })).toBeTruthy();
      expect(screen.queryByRole("group", { name: "Project counts" })).toBeNull();
      expect(storageState.get("overview:layout:v1")).toBe("widgets");
      fireEvent.click(screen.getByRole("button", { name: "Widget layout" }));
      view.rerender(projectSurface("project-2"));
      expect(await screen.findByRole("heading", { name: /^Current work/ })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Edit widgets" })).toBeNull();
    });

    it("uses the sidebar session roster for Metrics and Activity even when project detail omits sessions", async () => {
      mockGetProject.mockResolvedValue({ project: arrangedProject, resources: [], runtime_links: [], sessions: [] });
      mockListSessions.mockResolvedValue({ sessions: [
        session("s1", { agent_name: "Peer", awaiting_assistant: true }),
        session("archived", { archived_at: 123 }),
        session("elsewhere", { project_id: "project-2" }),
      ] });
      renderProject();
      expect(await screen.findByRole("button", { name: /^Peer,/ })).toBeTruthy();
      // Return to the saved arrangement to inspect its Metrics summary.
      fireEvent.click(screen.getByRole("button", { name: "At a glance" }));
      expect(screen.getByText("24-hour token usage unavailable for 1 project session")).toBeTruthy();
      mockListSessions.mockResolvedValue({ sessions: [] });
      act(() => window.dispatchEvent(new CustomEvent("lens:sessions-refresh")));
      expect(await screen.findByText("24-hour token usage unavailable for 0 project sessions")).toBeTruthy();
    });

    it("omits the Metrics denominator when the session inventory is unavailable", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      renderProject();
      await screen.findByRole("heading", { name: "Nexus", level: 1 });
      const stats = screen.getByRole("region", { name: "Stats" });
      expect(statPairs(stats)[0]).toEqual(["—", "Running sessions"]);
      expect(within(screen.getByRole("region", { name: "Activity" })).queryByRole("list", { name: "Agents working now" })).toBeNull();
    });

    it("folds Metrics in a saved arrangement, opened from its summary row, with no denominator while the roster is unknown", async () => {
      mockGetProject.mockResolvedValue({ project: arrangedProject, resources: [], runtime_links: [], sessions: [] });
      inspectWidgets = false;
      renderProject();
      await screen.findByRole("region", { name: "Project metrics" });
      expect(screen.queryByRole("tab", { name: "Metrics" })).toBeNull();
      const section = screen.getByRole("region", { name: "Project metrics" });
      const summary = within(section).getByRole("button", { name: /Metrics/ });
      expect(summary.getAttribute("aria-expanded")).toBe("false");
      expect(within(section).getByText("Tokens · 24h").closest("[hidden]")).toBeTruthy();
      fireEvent.click(summary);
      expect(summary.getAttribute("aria-expanded")).toBe("true");
      expect(within(section).getByText("Tokens · 24h").closest("[hidden]")).toBeNull();
      expect(within(section).getByText("24-hour token usage unavailable")).toBeTruthy();
    });

    it("preserves in-flight observations for roster members from hosts with populated project detail", async () => {
      mockGetProject.mockResolvedValue({
        project, resources: [], runtime_links: [],
        sessions: [session("s1", { agent_name: "Peer", is_running: true })],
      });
      mockListSessions.mockResolvedValue({ sessions: [session("s1", { is_running: false })] });
      renderProject();
      expect(await screen.findByRole("button", { name: /^Peer,/ })).toBeTruthy();
      const stats = screen.getByRole("region", { name: "Stats" });
      expect(statPairs(stats)[0]).toEqual(["1", "Running sessions"]);
    });

    it("uses the runtime digest for running sessions beyond its bounded list of named rows", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      mockListSessions.mockResolvedValue({ sessions: [
        session("s1", { agent_name: "Peer" }), session("s2"),
      ] });
      vi.mocked(projectStatusDigest).mockResolvedValueOnce(digest({
        running_sessions: 2, sessions: [{ id: "s1", status: "running" }],
      }) as never);
      renderProject();
      expect(await screen.findByRole("button", { name: /^Peer,/ })).toBeTruthy();
      const stats = screen.getByRole("region", { name: "Stats" });
      expect(statPairs(stats)[0]).toEqual(["2", "Running sessions"]);
      vi.mocked(projectStatusDigest).mockResolvedValueOnce(digest() as never);
      act(() => window.dispatchEvent(new CustomEvent("lens:sessions-refresh")));
      await waitFor(() => expect(statPairs(stats)[0]).toEqual(["0", "Running sessions"]));
    });

    it("uses the shared quiet New session action and puts project administration in one named menu", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], sessions: [], runtime_links: [] });
      renderProject();
      const hero = (await screen.findByRole("heading", { name: "Nexus" })).closest("section")!;
      const actions = within(hero);
      expect([...hero.querySelectorAll('[data-lens-variant="quiet"]')]).toEqual([
        actions.getByRole("button", { name: "New session" }),
      ]);
      expect(actions.getByRole("button", { name: "Documents" })).toBeTruthy();
      expect(actions.getByRole("button", { name: "Coding mode" })).toBeTruthy();
      expect(actions.queryByRole("button", { name: "Edit" })).toBeNull();
      const more = actions.getByRole("button", { name: "More project actions" });
      expect(more.title).toBe("More project actions");
      fireEvent.keyDown(more, { key: "Enter" });
      const menu = within(await screen.findByRole("menu"));
      expect(menu.getAllByRole("menuitem").map(item => item.textContent)).toEqual([
        "Projects Center", "Edit", "Concierge",
      ]);
      fireEvent.click(menu.getByRole("menuitem", { name: "Edit" }));
      expect(await screen.findByRole("textbox", { name: "Purpose" })).toBeTruthy();
    });

    it("keeps the two hidden header shortcuts available in the narrow overflow menu", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], sessions: [], runtime_links: [] });
      renderProject();
      const hero = (await screen.findByRole("heading", { name: "Nexus" })).closest("section")!;
      // jsdom does not evaluate container queries. Apply their display result.
      const secondary = within(hero).getByRole("button", { name: "Documents" })
        .closest<HTMLElement>(".lens-projects-hero-secondary")!;
      expect(secondary).toBeTruthy();
      secondary.style.display = "none";
      const more = within(hero).getByRole("button", { name: "More project actions" });
      fireEvent.keyDown(more, { key: "Enter" });
      const menu = within(await screen.findByRole("menu"));
      expect(menu.getByRole("menuitem", { name: "Coding mode" }).getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(menu.getByRole("menuitem", { name: "Documents" }));
      // Documents is the Nerve Center tab (C-004).
      expect(screen.getByRole("tab", { name: "Nerve Center" }).getAttribute("aria-selected")).toBe("true");
    });

    it("keeps one tab row above the Horizon artwork or the explicit widget header", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], sessions: [], runtime_links: [] });
      for (const layout of ["glance", "widgets"]) {
        inspectWidgets = layout === "widgets";
        const view = renderProject();
        const heading = inspectWidgets
          ? await screen.findByRole("heading", { name: "Nexus", level: 1 })
          : await screen.findByText("Nexus", { selector: ".pc-horizon .eyebrow span" });
        const inner = document.querySelector<HTMLElement>(".lens-projects-dashboard-inner")!;
        expect(inner.dataset.project).toBe("true");
        const panel = document.getElementById("project-dashboard-panel")!;
        const tabRow = inner.querySelector(":scope > .lens-projects-tab-row")!;
        // The hero sits inside the page, below the tab row, in both Overview layouts.
        expect(panel.contains(heading)).toBe(true);
        expect(tabRow.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        for (const tab of ["Action Board", "Jobs", "Threads", "Settings", "Decisions", "Needs you", "Coding/Files", "Nerve Center"]) {
          fireEvent.click(screen.getAllByRole("tab").find(each => each.textContent?.startsWith(tab))!);
          // No second header: nothing of the project's identity or shortcuts above the tabs.
          expect(screen.queryByRole("heading", { name: "Nexus", level: 1 })).toBeNull();
          expect(screen.queryByRole("button", { name: "Coding mode" })).toBeNull();
          expect(screen.queryByRole("button", { name: "New session" })).toBeNull();
          const row = inner.querySelector(":scope > .lens-projects-tab-row")!;
          expect(row).toBe(tabRow);
          const before = [...inner.children].slice(0, [...inner.children].indexOf(row));
          expect(before.filter(child => child.matches("section, header, h1") || child.querySelector("section, header, h1"))).toEqual([]);
        }
        view.unmount();
      }
    });

    it("keeps New session, Documents and Coding mode in one menu at the tab row's end off Overview, and Edit opens the hero's editor", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], sessions: [], runtime_links: [] });
      renderProject();
      await screen.findByRole("heading", { name: "Nexus", level: 1 });
      // On Overview the hero's own menu holds them; the tab row has none.
      const tabRow = () => document.querySelector<HTMLElement>(".lens-projects-dashboard-inner > .lens-projects-tab-row")!;
      expect(within(tabRow()).queryByRole("button", { name: "More project actions" })).toBeNull();
      fireEvent.click(screen.getAllByRole("tab").find(each => each.textContent?.startsWith("Threads"))!);
      const more = within(tabRow()).getByRole("button", { name: "More project actions" });
      expect(more.classList.contains("lens-projects-tab-actions")).toBe(true);
      fireEvent.keyDown(more, { key: "Enter" });
      let menu = within(await screen.findByRole("menu"));
      expect(menu.getAllByRole("menuitem").map(item => item.textContent)).toEqual([
        "New session", "Documents", "Coding mode", "Projects Center", "Edit", "Concierge",
      ]);
      expect(menu.getByRole("menuitem", { name: "Coding mode" }).getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(menu.getByRole("menuitem", { name: "Documents" }));
      expect(screen.getByRole("tab", { name: "Nerve Center" }).getAttribute("aria-selected")).toBe("true");
      fireEvent.keyDown(within(tabRow()).getByRole("button", { name: "More project actions" }), { key: "Enter" });
      menu = within(await screen.findByRole("menu"));
      fireEvent.click(menu.getByRole("menuitem", { name: "Edit" }));
      expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
      expect(await screen.findByRole("textbox", { name: "Purpose" })).toBeTruthy();
    });

    it("places the tab row by one rule for every tab, not only at a glance", () => {
      const css = readFileSync(resolve(process.cwd(), "src/ui/extensions/projects-dashboard/projects-dashboard.css"), "utf8");
      const glance = readFileSync(resolve(process.cwd(), "src/ui/extensions/projects-dashboard/project-glance.css"), "utf8");
      expect(css).toMatch(/\.lens-projects-dashboard-inner\[data-project\] \{\s*padding: 0 clamp\(/);
      expect(css).toMatch(/\.lens-projects-dashboard-inner\[data-project\] > \.lens-projects-tab-row \{\s*margin-block: 0 var\(--lens-space-4\);\s*min-block-size: 42px;/);
      // Nothing at a glance moves or re-insets the tab row itself.
      expect(glance).not.toMatch(/\[data-glance\] > \.lens-projects-tab-row/);
      expect(glance).not.toMatch(/\.lens-projects-dashboard-inner\[data-glance\] \{/);
    });

    const railWidthKey = "overview:rail-width:v1";
    const findRailHandle = () => screen.findByRole("separator", { name: "Resize Overview rail" });

    it("resizes the rail with arrows, restores the user's width across projects, and resets on double-click", async () => {
      mockGetProject.mockImplementation(async (id) => ({
        project: { ...project, id }, resources: [], runtime_links: [], sessions: [],
      }));
      const view = renderProject();
      const handle = await findRailHandle();
      expect(handle.tabIndex).toBe(0);
      expect(document.getElementById(handle.getAttribute("aria-controls")!)?.dataset.slot).toBe("rail");
      expect(handle.getAttribute("aria-valuenow")).toBe("416");
      fireEvent.keyDown(handle, { key: "ArrowLeft" });
      expect(handle.getAttribute("aria-valuenow")).toBe("432");
      expect(storageState.get(railWidthKey)).toBe(432);

      view.unmount();
      render(projectSurface("project-2"));
      const restored = await findRailHandle();
      expect(restored.getAttribute("aria-valuenow")).toBe("432");
      fireEvent.keyDown(restored, { key: "ArrowRight" });
      fireEvent.keyDown(restored, { key: "ArrowRight" });
      expect(restored.getAttribute("aria-valuenow")).toBe("400");
      fireEvent.doubleClick(restored);
      expect(restored.getAttribute("aria-valuenow")).toBe("416");
      expect(storageState.get(railWidthKey)).toBe(416);
    });

    it.each([
      [10, "256", "ArrowRight"],
      [9999, "560", "ArrowLeft"],
    ])("bounds the stored width %s and keyboard resizing", async (saved, limit, key) => {
      storageState.set(railWidthKey, saved);
      renderProject();
      const handle = await findRailHandle();
      expect(handle.getAttribute("aria-valuenow")).toBe(limit);
      fireEvent.keyDown(handle, { key });
      expect(handle.getAttribute("aria-valuenow")).toBe(limit);
    });

    it("keeps the rail resizable when storage is inaccessible", async () => {
      const read = vi.spyOn(storageState, "has").mockImplementation((key) => {
        if (key === railWidthKey) throw new Error("Storage denied");
        return false;
      });
      const write = vi.spyOn(storageState, "set").mockImplementation(() => { throw new Error("Storage full"); });
      try {
        renderProject();
        const handle = await findRailHandle();
        expect(handle.getAttribute("aria-valuenow")).toBe("416");
        fireEvent.keyDown(handle, { key: "ArrowLeft" });
        expect(handle.getAttribute("aria-valuenow")).toBe("432");
        expect(write).toHaveBeenCalledWith(railWidthKey, 432);
      } finally {
        read.mockRestore();
        write.mockRestore();
      }
    });

    it("drags the rail from its current width and persists the final clamped width on release", async () => {
      renderProject();
      const handle = await findRailHandle();
      handle.setPointerCapture = vi.fn();
      const frames: FrameRequestCallback[] = [];
      const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        frames.push(cb);
        return frames.length;
      });
      const cancelRaf = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
        frames.length = 0;
      });
      try {
        const pointer = (event: string, clientX: number) =>
          fireEvent(handle, Object.assign(new MouseEvent(event, { bubbles: true, clientX }), { pointerId: 1 }));
        pointer("pointerdown", 640);
        expect(handle.setPointerCapture).toHaveBeenCalledWith(1);
        pointer("pointermove", 600);
        expect(frames).toHaveLength(1);
        frames.shift()?.(16);
        expect(handle.getAttribute("aria-valuenow")).toBe("456");
        expect(handle.parentElement?.style.getPropertyValue("--overview-rail-width")).toBe("456px");
        expect(storageState.has(railWidthKey)).toBe(false);
        pointer("pointerup", 420);
        expect(handle.getAttribute("aria-valuenow")).toBe("560");
        expect(storageState.get(railWidthKey)).toBe(560);
      } finally {
        raf.mockRestore();
        cancelRaf.mockRestore();
      }
    });

    const statPairs = (region: HTMLElement) =>
      Array.from(region.querySelectorAll("ul > li")).map((cell) =>
        Array.from(cell.children, (element) => element.textContent),
      );

    it("replaces the header sentence and the NOW section with one stat strip", async () => {
      vi.mocked(projectStatusDigest).mockResolvedValueOnce(digest() as never);
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      const item = (id: string, status: string, projectId = "project-1") => ({
        id,
        title: id,
        description: "",
        status,
        egregoreProjectId: projectId,
        assignee: { type: "user", id: "" },
        metadata: {},
        updatedAt: 1,
      });
      const items = [
        item("a", "todo"),
        item("b", "in_progress"),
        item("c", "blocked"),
        item("d", "done"),
        item("e", "cancelled"),
        item("f", "todo", "project-2"),
      ];
      projectIntegrations.push(
        actionBoardIntegration({ getSnapshot: () => items, subscribe: () => () => undefined, refresh: async () => items }),
      );
      renderProject();
      await screen.findByRole("heading", { level: 1, name: "Nexus" });
      const stats = await screen.findByRole("region", { name: "Stats" });
      await waitFor(() => expect(statPairs(stats)[2]).toEqual(["0", "Draft plans"]));
      expect(statPairs(stats)).toEqual([
        ["0", "Running sessions"],
        ["3", "Open actions"],
        ["0", "Draft plans"],
        ["4", "Actions total"],
        // Actionables: nothing here is the person's; the decisions source is not read in this test.
        ["—", "need you"],
      ]);
      expect(Array.from(stats.querySelectorAll("li")).map((cell) => cell.getAttribute("data-zero"))).toEqual([
        "true",
        null,
        "true",
        null,
        null,
      ]);
      const beforeEdit = statPairs(stats);
      fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
      expect(statPairs(stats)).toEqual(beforeEdit);
      expect(stats.querySelector("li > strong:first-child")?.textContent).toBe("0");
      expect(stats.closest("[data-slot]")?.getAttribute("data-slot")).toBe("top");
      // The sentence the header and the NOW section both printed is gone.
      expect(document.body.textContent).not.toContain("10 open actions");
      expect(document.body.textContent).not.toContain("0 running ·");
      expect(screen.queryByText("NOW")).toBeNull();
      // The purpose is the name's hover, not a line under it.
      expect(screen.getByRole("heading", { level: 1, name: "Nexus" }).getAttribute("title")).toBe("Agent message bus");
      expect(screen.queryByText("Agent message bus")).toBeNull();
    });

    it("shows an unknown count as a muted dash", async () => {
      mockGetProject.mockResolvedValue(null);
      renderProject();
      const stats = await screen.findByRole("region", { name: "Stats" });
      expect(statPairs(stats)).toEqual([
        ["—", "Running sessions"],
        ["—", "Open actions"],
        ["—", "Draft plans"],
        ["—", "Actions total"],
        ["—", "need you"],
      ]);
      expect(stats.querySelector("li")?.getAttribute("data-unknown")).toBe("true");
    });

    it("keeps missing tracker and repo evidence distinct from a confirmed zero", async () => {
      mockGetProject.mockResolvedValue(null);
      vi.mocked(projectStatusDigest).mockResolvedValueOnce(null as never);
      renderProject();
      for (const title of ["Trackers", "Folders"]) {
        const widget = await screen.findByRole("region", { name: title });
        expect(within(widget).getByRole("img", { name: `${title} unavailable` }).textContent).toContain("—");
      }
      expect(screen.getByRole("button", { name: "Link folder" })).toBeTruthy();
    });

    it("lists the project's plans as its trackers and opens one as a page of the Nerve Center tab", async () => {
      (await import("../project-wiki/nerveIndex")).resetNerveIndexForTests();
      // The page index, independent of the Control Center tracker, is the home source.
      vi.mocked(listProjectDocs).mockImplementation(async (_, kind) => ({
        docs: kind === "plans" ? [{ kind, slug: "e1-registration", path: "/plans/e1-registration.md", title:"E1 prerequisite", updated_at: 1 }] : [],
      }) as never);
      vi.mocked(projectStatusDigest).mockResolvedValueOnce(
        digest({
          docs: [
            { kind: "plans", slug: "f2-lens", title: "F2: Lens adaptation", status: "active", open_comments: 2 },
            { kind: "plans", slug: "e1-registration", title: "E1 prerequisite", status: "draft", open_comments: 0 },
            { kind: "reports", slug: "weekly", title: "Weekly", status: "active", open_comments: 0 },
            { kind: "plans", title: "No slug" },
          ],
        }) as never,
      );
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      renderProject();
      const trackers = await screen.findByRole("region", { name: "Trackers" });
      const list = await within(trackers).findByRole("list", { name: "Project trackers" });
      const rows = within(list).getAllByRole("button");
      expect(rows.map((row) => row.textContent)).toEqual([
        expect.stringContaining("F2: Lens adaptation"),
        expect.stringContaining("E1 prerequisite"),
      ]);
      expect(within(rows[0]).getByRole("img", { name: "2 open comments" }).textContent).toBe("2");
      expect(within(rows[1]).queryByRole("img")).toBeNull();
      expect(trackers.closest("[data-slot]")?.getAttribute("data-slot")).toBe("below");
      mockOpenSurface.mockClear();
      fireEvent.click(rows[0]);
      // The plan opens as a page inside the Nerve Center tab (C-004): its
      // breadcrumb is the way back, "Open in its own tab" is in its header.
      expect(screen.getByRole("tab", { name: "Nerve Center" }).getAttribute("aria-selected")).toBe("true");
      const crumb = within(await screen.findByRole("navigation", { name: "Breadcrumb" }));
      expect(crumb.getByRole("button", { name: /Nerve Center$/ })).toBeTruthy();
      expect(mockOpenSurface).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Open in its own tab" }));
      expect(mockOpenSurface).toHaveBeenLastCalledWith(
        expect.objectContaining({
          extensionSurfaceId: "project-document",
          params: { projectId: "project-1", kind: "plans", slug: "f2-lens" },
          dedupeParams: ["projectId", "kind", "slug"],
          placement: "tab",
        }),
      );
      // Back to the Nerve Center home, in the same tab, by the breadcrumb.
      fireEvent.click(crumb.getByRole("button", { name: /Nerve Center$/ }));
      expect(await screen.findByRole("heading", { level: 1, name: "Nerve Center" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Open in its own tab" })).toBeNull();
      expect(screen.queryByRole("region", { name: "Plans in progress" })).toBeNull();
      const plans = within(await screen.findByRole("list", {name: "All pages"}));
      fireEvent.click(plans.getByRole("button", { name: /E1 prerequisite/ }));
      vi.mocked(listProjectDocs).mockResolvedValue({docs:[]} as never);
      expect(await screen.findByRole("button", { name: "Open in its own tab" })).toBeTruthy();
    });

    it("says a project without trackers has none, in one quiet line", async () => {
      vi.mocked(projectStatusDigest).mockResolvedValueOnce(digest() as never);
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      renderProject();
      const trackers = await screen.findByRole("region", { name: "Trackers" });
      expect(trackers.classList.contains("lens-projects-widget-collapsed")).toBe(true);
      await waitFor(() => expect(trackers.querySelector("header")?.title).toBe("No trackers"));
      expect(trackers.querySelector(".lens-projects-widget-body")).toBeNull();
      expect(within(trackers).queryByRole("list")).toBeNull();
    });

    it("shows who is working in Activity (running and waiting sessions, subagents marked), never idle ones", async () => {
      // Equal timestamps exercise stable order within the running group.
      const fiveMinutesAgo = Date.now() - 5 * 60_000;
      mockGetProject.mockResolvedValue({
        project,
        resources: [],
        runtime_links: [],
        sessions: [
          session("s1", { updated_at: fiveMinutesAgo, agent_name: "peer", title: "Fix the gateway hang", is_running: true }),
          session("s2", { updated_at: fiveMinutesAgo, agent_name: "triage", title: "Idle work" }),
          session("s3", { updated_at: fiveMinutesAgo, agent_name: "Bot", title: "Review the port", awaiting_assistant: true }),
          session("s4", { updated_at: fiveMinutesAgo, agent_name: "worker-1", title: "Grep the logs", is_running: true, parent_id: "s1" }),
        ],
      });
      renderProject();
      const activity = await screen.findByRole("region", { name: "Activity" });
      const list = await within(activity).findByRole("list", { name: "Agents working now" });
      const names = within(list)
        .getAllByRole("button")
        .map((row) => row.getAttribute("aria-label"));
      expect(names).toEqual([
        "peer, Fix the gateway hang, 5m",
        "worker-1 (subagent), Grep the logs, 5m",
        "Bot, Review the port, 5m",
      ]);
      expect(activity.textContent).not.toContain("triage");
      // Each row is the agent's avatar, name, what and since when.
      expect(list.querySelectorAll("svg.lens-projects-avatar")).toHaveLength(3);
      // Running sessions counts the running ones only.
      const stats = screen.getByRole("region", { name: "Stats" });
      expect(statPairs(stats)[0]).toEqual(["2", "Running sessions"]);
      fireEvent.click(within(list).getAllByRole("button")[0]);
      expect(mockTo).toHaveBeenCalledWith({ kind: "session", sessionId: "s1" });
    });

    it("shows empty activity cleanly when nobody is working, and follows session changes", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [session("s1")] });
      renderProject();
      const activity = await screen.findByRole("region", { name: "Activity" });
      expect(within(activity).queryByRole("list", { name: "Agents working now" })).toBeNull();
      expect(await within(activity).findByText("No activity yet")).toBeTruthy();
      mockGetProject.mockResolvedValue({
        project,
        resources: [],
        runtime_links: [],
        sessions: [session("s1", { agent_name: "peer", is_running: true })],
      });
      act(() => {
        window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
      });
      expect(await within(activity).findByRole("button", { name: /^peer,/ })).toBeTruthy();
    });

    it("shows metrics only as reported numbers: a muted dash for each until the runtime reports them", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [session("s1", { total_tokens: 999 })] });
      renderProject();
      const metrics = await screen.findByRole("region", { name: "Metrics" });
      expect(metrics.classList.contains("lens-projects-widget-collapsed")).toBe(true);
      expect(metrics.querySelector("header")?.title).toMatch(/Tokens \(24h\).*Tool calls.*Context budget/i);
      expect(metrics.querySelector(".lens-projects-widget-body")).toBeNull();
      expect(metrics.textContent).toContain("—");
      expect(metrics.textContent).not.toContain("999");
      expect(metrics.closest("[data-slot]")?.getAttribute("data-slot")).toBe("rail");
    });

    // The rail follows the complete main column when the pane stacks.
    const WIDGET_TITLES = [
      "Stats",
      "Action Board",
      "Trackers",
      "Activity",
      "Open decisions",
      "Agents and channels",
      "Folders",
      "Metrics",
    ];
    // Agents and channels moved to the Projects bar, and open decisions are Actionables rows:
    // both off the Overview by default.
    const DEFAULT_TITLES = WIDGET_TITLES.filter((title) => title !== "Agents and channels" && title !== "Open decisions");
    // Agents and channels shows here once added back (an earlier test's saved layout); Open decisions does not.
    const SHOWN_TITLES = WIDGET_TITLES.filter((title) => title !== "Open decisions");
    const removeButtons = () =>
      screen.queryAllByRole("button", { name: /^Remove .* widget$/ }).map((button) => button.getAttribute("aria-label"));

    it("leaves Agents and channels off the Overview by default, in the tray, and remembers adding it back", async () => {
      storageState.clear();
      inspectWidgets = true;
      // An Overview layout saved before the move (Folders removed) keeps that choice.
      storageState.set("overview:hidden:v1:project-1", ["repos"]);
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      renderProject();
      await screen.findByRole("heading", { level: 1, name: "Nexus" });
      // On a wide page only the narrow-only copy exists, and CSS hides it.
      const pageAgents = () => screen.queryAllByRole("region", { name: "Agents and channels" })
        .filter((region) => !region.closest("[data-narrow-only]"));
      expect(pageAgents()).toEqual([]);
      expect(screen.queryByRole("region", { name: "Folders" })).toBeNull();
      for (const title of DEFAULT_TITLES.filter((title) => title !== "Folders")) {
        expect(screen.getByRole("region", { name: title })).toBeTruthy();
      }
      // No hole: the rail holds the remaining rail widgets only.
      const rail = document.querySelector("[data-slot=rail]")!;
      expect(rail.querySelectorAll("section, [role=region]").length).toBeGreaterThan(0);
      fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
      fireEvent.click(screen.getByRole("button", { name: "Add Agents and channels widget" }));
      expect(screen.getByRole("region", { name: "Agents and channels" })).toBeTruthy();
      expect(storageState.get("overview:shown:v1:project-1")).toEqual(["agents"]);
      expect(storageState.get("overview:hidden:v1:project-1")).toEqual(["repos"]);
      fireEvent.click(screen.getByRole("button", { name: "Remove Agents and channels widget" }));
      expect(pageAgents()).toEqual([]);
      expect(storageState.get("overview:shown:v1:project-1")).toEqual([]);
    });

    it("keeps Agents and channels for a narrow page, where the Projects bar is squeezed, without a Remove control", async () => {
      storageState.clear();
      inspectWidgets = true;
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      renderProject();
      await screen.findByRole("heading", { level: 1, name: "Nexus" });
      // Drawn in the rail slot, shown by CSS only when the page is narrow.
      const narrow = document.querySelector("[data-slot=rail] [data-narrow-only=agents]")!;
      expect(narrow).toBeTruthy();
      expect(narrow.className).toBe("lens-projects-overview-narrow-only");
      const css = readFileSync(resolve(process.cwd(), "src/ui/extensions/projects-dashboard/projects-dashboard.css"), "utf8");
      expect(css).toMatch(/\.lens-projects-overview-narrow-only \{\s*display: none;/);
      expect(css).toMatch(/@container projects-dashboard \(max-width: 640px\) \{\s*\.lens-projects-overview-narrow-only \{\s*display: contents;/);
      // Edit mode lists it in the tray instead.
      fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
      expect(document.querySelector("[data-narrow-only]")).toBeNull();
      expect(screen.getByRole("button", { name: "Add Agents and channels widget" })).toBeTruthy();
    });

    it("shows every widget by default and offers Edit widgets only on the Overview tab", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      renderProject();
      await screen.findByRole("heading", { level: 1, name: "Nexus" });
      for (const title of SHOWN_TITLES) expect(screen.getByRole("region", { name: title })).toBeTruthy();
      const column = document.querySelector(".lens-projects-overview-column");
      expect(column?.querySelector("[data-slot=main]")).toBeTruthy();
      expect(column?.querySelector("[data-slot=below]")).toBeTruthy();
      expect(column?.parentElement?.lastElementChild?.getAttribute("data-slot")).toBe("rail");
      expect(removeButtons()).toEqual([]);
      expect(screen.queryByRole("region", { name: "Add widget" })).toBeNull();
      expect(screen.getByRole("button", { name: "Edit widgets" })).toBeTruthy();
      fireEvent.click(screen.getByRole("tab", { name: "Nerve Center" }));
      expect(screen.queryByRole("button", { name: "Edit widgets" })).toBeNull();
    });

    it("edit mode puts a Remove control on every widget and the Add widget tray; Done editing hides them", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      renderProject();
      await screen.findByRole("heading", { level: 1, name: "Nexus" });
      fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
      expect(removeButtons()).toEqual(SHOWN_TITLES.map((title) => `Remove ${title} widget`));
      // Each control sits in its own widget.
      for (const title of SHOWN_TITLES) {
        expect(within(screen.getByRole("region", { name: title })).getByRole("button", { name: `Remove ${title} widget` })).toBeTruthy();
      }
      const tray = screen.getByRole("region", { name: "Add widget" });
      // Only the off-by-default decisions panel waits in the tray.
      expect(within(tray).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Add Open decisions widget"]);
      fireEvent.click(screen.getByRole("button", { name: "Done editing" }));
      expect(removeButtons()).toEqual([]);
      expect(screen.queryByRole("region", { name: "Add widget" })).toBeNull();
      expect(screen.getByRole("button", { name: "Edit widgets" })).toBeTruthy();
    });

    it("removes a widget into the tray and adds it back, moving focus to the control that brings it back", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      projectIntegrations.push(
        actionBoardIntegration({ getSnapshot: () => [], subscribe: () => () => undefined, refresh: async () => [] }),
      );
      renderProject();
      await screen.findByRole("heading", { level: 1, name: "Nexus" });
      fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));

      fireEvent.click(screen.getByRole("button", { name: "Remove Trackers widget" }));
      expect(screen.queryByRole("region", { name: "Trackers" })).toBeNull();
      const tray = screen.getByRole("region", { name: "Add widget" });
      const add = within(tray).getByRole("button", { name: "Add Trackers widget" });
      expect(document.activeElement).toBe(add);

      // A contributed widget is removed the same way, from its own header.
      fireEvent.click(screen.getByRole("button", { name: "Remove Action Board widget" }));
      expect(screen.queryByRole("region", { name: "Action Board" })).toBeNull();
      expect(within(tray).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
        "Add Action Board widget",
        "Add Trackers widget",
        "Add Open decisions widget",
      ]);

      fireEvent.click(within(tray).getByRole("button", { name: "Add Trackers widget" }));
      const trackers = screen.getByRole("region", { name: "Trackers" });
      expect(trackers.closest("[data-slot]")?.getAttribute("data-slot")).toBe("below");
      expect(document.activeElement).toBe(within(trackers).getByRole("button", { name: "Remove Trackers widget" }));
      expect(within(tray).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
        "Add Action Board widget",
        "Add Open decisions widget",
      ]);

      // Leaving edit mode keeps the layout: the removed widget stays away.
      fireEvent.click(screen.getByRole("button", { name: "Done editing" }));
      expect(screen.queryByRole("region", { name: "Action Board" })).toBeNull();
      expect(screen.getByRole("region", { name: "Trackers" })).toBeTruthy();
    });

    it("keeps a separate widget layout for each project and restores additions after a remount", async () => {
      mockGetProject.mockImplementation(async (id) => ({
        project: { ...project, id, name: id }, resources: [], runtime_links: [], sessions: [],
      }));
      const view = renderProject();
      await screen.findByRole("heading", { level: 1, name: "project-1" });
      fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
      fireEvent.click(screen.getByRole("button", { name: "Remove Folders widget" }));

      view.rerender(projectSurface("project-2"));
      await screen.findByRole("heading", { level: 1, name: "project-2" });
      expect(screen.getByRole("region", { name: "Folders" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
      fireEvent.click(screen.getByRole("button", { name: "Remove Metrics widget" }));

      view.unmount();
      const restored = renderProject();
      await screen.findByRole("heading", { level: 1, name: "project-1" });
      expect(screen.queryByRole("region", { name: "Folders" })).toBeNull();
      expect(screen.getByRole("region", { name: "Metrics" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
      fireEvent.click(screen.getByRole("button", { name: "Add Folders widget" }));

      restored.rerender(projectSurface("project-2"));
      await screen.findByRole("heading", { level: 1, name: "project-2" });
      expect(screen.queryByRole("region", { name: "Metrics" })).toBeNull();
      restored.rerender(projectSurface("project-1"));
      await screen.findByRole("heading", { level: 1, name: "project-1" });
      expect(screen.getByRole("region", { name: "Folders" })).toBeTruthy();
    });

    it("renders the default widgets and allows editing when storage reads and writes fail", async () => {
      const read = vi.spyOn(storageState, "has").mockImplementation((key) => {
        if (key.startsWith("overview:hidden:")) throw new Error("Storage denied");
        return false;
      });
      const write = vi.spyOn(storageState, "set").mockImplementation(() => { throw new Error("Storage full"); });
      try {
        mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
        renderProject();
        await screen.findByRole("heading", { level: 1, name: "Nexus" });
        for (const title of DEFAULT_TITLES) expect(screen.getByRole("region", { name: title })).toBeTruthy();
        expect(read).toHaveBeenCalledWith("overview:hidden:v1:project-1");
        fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
        fireEvent.click(screen.getByRole("button", { name: "Remove Folders widget" }));
        expect(screen.queryByRole("region", { name: "Folders" })).toBeNull();
        expect(write).toHaveBeenCalledWith("overview:hidden:v1:project-1", ["repos"]);
        fireEvent.click(screen.getByRole("button", { name: "Add Folders widget" }));
        expect(screen.getByRole("region", { name: "Folders" })).toBeTruthy();
      } finally {
        read.mockRestore();
        write.mockRestore();
      }
    });

    it("ignores malformed layouts and restores known widgets from older saved preferences", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      const key = "overview:hidden:v1:project-1";
      storageState.set(key, { invalid: true });
      const view = renderProject();
      await screen.findByRole("heading", { level: 1, name: "Nexus" });
      for (const title of DEFAULT_TITLES) expect(screen.getByRole("region", { name: title })).toBeTruthy();

      view.unmount();
      storageState.set(key, ["retired-widget", "repos", null, "repos"]);
      renderProject();
      await screen.findByRole("heading", { level: 1, name: "Nexus" });
      fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
      expect(within(screen.getByRole("region", { name: "Add widget" })).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(
        expect.arrayContaining(["Add Folders widget", "Add Open decisions widget"]),
      );
      fireEvent.click(screen.getByRole("button", { name: "Add Folders widget" }));
      expect(storageState.get(key)).toEqual([]);
    });

    it("lets the main area take the page when every rail widget is removed", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      renderProject();
      await screen.findByRole("heading", { level: 1, name: "Nexus" });
      fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
      for (const title of ["Agents and channels", "Folders", "Metrics"]) {
        fireEvent.click(screen.getByRole("button", { name: `Remove ${title} widget` }));
      }
      expect(document.querySelector("[data-slot=rail]")).toBeNull();
      expect(screen.queryByRole("separator", { name: "Resize Overview rail" })).toBeNull();
      expect(document.querySelector(".lens-projects-overview-grid")?.getAttribute("data-rail")).toBe("none");

      // Done restores the narrow Agents fallback, not a regular rail.
      fireEvent.click(screen.getByRole("button", { name: "Done editing" }));
      const fallback = document.querySelector("[data-slot=rail][data-fallback-only]");
      expect(fallback?.firstElementChild?.getAttribute("data-narrow-only")).toBe("agents");
      expect(fallback?.children).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
      fireEvent.click(screen.getByRole("button", { name: "Add Folders widget" }));
      fireEvent.click(screen.getByRole("button", { name: "Done editing" }));
      const restoredRail = document.querySelector("[data-slot=rail]");
      expect(restoredRail?.hasAttribute("data-fallback-only")).toBe(false);
      expect(screen.getByRole("region", { name: "Folders" }).closest("[data-slot]")).toBe(restoredRail);
    });

    it("lists open decisions as Actionables; the Open decisions panel comes back from the tray with the Decisions tab's cards", async () => {
      mockGetProject.mockResolvedValue({ project, resources: [], runtime_links: [], sessions: [] });
      decisionsReader.current = vi.fn();
      const decision = {
        id: "d1",
        ref: "D-10",
        project_id: "project-1",
        track_id: null,
        title: "Standard set-option call: accept as a stated limit?",
        context: "",
        area: "",
        options: [
          { key: "a", label: "Accept", description: "" },
          { key: "b", label: "Revisit", description: "" },
        ],
        recommended_key: "a",
        recommendation: "",
        state: "open",
        origin: "local_user",
        asked_by: { type: "user", id: "user", label: "User" },
        answer: null,
        revision: 1,
        created_at: 1,
        updated_at: 1,
        decided_at: null,
      };
      projectIntegrations.push({
        extension: { id: "lens.action-board" },
        integration: {
          id: "action-board",
          title: "Action Board",
          contract: "lens.project-action-board",
          version: 1,
          goToLabel: "Go to Action Board",
          Render: () => React.createElement("div", null, "board"),
          open: () => ({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} }),
          decisions: {
            subscribe: () => () => undefined,
            getSnapshot: (owner: unknown) => ({ owner, state: "current", decisions: [decision], openTotal: 3, readAt: 1 }),
            refresh: vi.fn(),
          },
        },
      });
      renderProject();
      // One "needs you": the decision is an Actionables row, the panel is off by default.
      expect(await screen.findByRole("button", { name: /^Open D-10 Standard set-option call: accept as a stated limit\?: decide$/ })).toBeTruthy();
      expect(screen.queryByRole("region", { name: "Open decisions" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Edit widgets" }));
      fireEvent.click(screen.getByRole("button", { name: "Add Open decisions widget" }));
      const needsYou = await screen.findByRole("region", { name: "Open decisions" });
      expect(needsYou.closest("[data-slot]")?.getAttribute("data-slot")).toBe("rail");
      expect(within(needsYou).getByRole("img", { name: "3 open decisions" }).textContent).toBe("3 open");
      const card = within(needsYou).getByRole("article", { name: "D-10 Standard set-option call: accept as a stated limit?" });
      const options = within(card).getByRole("list", { name: "Options for D-10" });
      expect(within(options).getAllByRole("listitem").map((option) => option.getAttribute("data-stage"))).toEqual([
        "active",
        null,
      ]);
      expect(options.querySelectorAll(".lens-projects-decision-star")).toHaveLength(1);
    });
  });

  it("keeps the Projects Center queue and header controls without duplicating rail usage", async () => {
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={
          {
            actions: { updateParams: mockUpdateParams },
            bus: { subscribe: vi.fn(() => vi.fn()) },
            capabilities: {
              layout: { available: true },
              project: { available: false },
              session: { available: false },
            },
            params: {},
          } as any
        }
        extension={{ id: "lens.projects" } as any}
        pane={{ params: {} } as any}
        updateParams={mockUpdateParams}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Projects Center" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /Needs you/ })).toBeNull();
    expect(screen.queryByText("What can Lens do?")).toBeNull();
    expect(screen.queryByText("Audit")).toBeNull();
    expect(screen.getByRole("heading", { name: "Projects" })).toBeTruthy();
    expect(mockUpdateParams).toHaveBeenCalledWith({}, { title: "Projects Center" });
    // CLI Manager contributes the Usage strip to the rail footer, not this pane.
    expect(screen.queryByRole("region", { name: "Harness usage" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Usage" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Open usage quick view" })).toBeNull();
    const header = screen.getByRole("heading", { name: "Projects Center" }).closest("header")!;
    expect(within(header).getByTitle("Active projects")).toBeTruthy();
    expect(within(header).queryByTitle("Projects with agents working")).toBeNull();
    expect(within(header).queryByTitle("Needs you")).toBeNull();
    expect(within(header).queryByRole("button", { name: "Side panel" })).toBeNull();
    expect(screen.queryByText("scope: all projects")).toBeNull();
    expect(screen.queryByText("Not reported")).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();

    expect(screen.queryByTestId("project-tile")).toBeNull();
  });

  it("coalesces inventory refresh bursts without publishing a superseded result", async () => {
    let finish!: (value: unknown) => void;
    mockListProjects.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    render(homeSurface());
    await waitFor(() => expect(mockListProjects).toHaveBeenCalledOnce());
    act(() => {
      for (let i = 0; i < 5; i++) window.dispatchEvent(new CustomEvent("lens:projects-refresh"));
    });
    expect(mockListProjects).toHaveBeenCalledOnce();
    await act(async () => finish({ projects: [{ id: "old", name: "Obsolete project", session_count: 0 }] }));
    await screen.findByRole("button", { name: "Egregore" });
    expect(screen.queryByRole("button", { name: "Obsolete project" })).toBeNull();
    expect(mockListProjects).toHaveBeenCalledTimes(2);
  });

  it("reads aggregate actions only through the official Action Board integration", async () => {
    const persistedAction = {
      id: "action-1",
      title: "Review canonical contract",
      description: "",
      status: "blocked",
      project: "Egregore",
      egregoreProjectId: "project-1",
      assignee: { type: "user", id: "operator" },
      metadata: {},
      updatedAt: 20,
    };
    mockActionSourceRefresh.mockResolvedValue([persistedAction]);
    projectIntegrations.push({
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board",
        contract: "lens.project-action-board",
        version: 1,
        title: "Action Board",
        goToLabel: "Go to Action Board",
        Render: () => null,
        open: () => ({
          extensionId: "lens.action-board",
          surfaceId: "action-board",
          params: {},
        }),
        actionItems: {
          getSnapshot: () => [],
          subscribe: () => () => undefined,
          refresh: mockActionSourceRefresh,
        },
      },
    });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;

    render(
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: false },
            session: { available: false },
          },
          params: {},
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: {} } as any}
        updateParams={mockUpdateParams}
      />,
    );

    expect(await screen.findByRole("heading", { name: "Review canonical contract" })).toBeTruthy();
    expect(mockActionSourceRefresh).toHaveBeenCalledOnce();
  });

  it("lists the person's unscoped To do tickets with Now, Left and Open but not Ready-only Done", async () => {
    mockActionSourceRefresh.mockResolvedValue([{
      id: "host-install",
      ref: "T-541",
      title: "Host: test the r8g build",
      description: "Now: READY. Lens-only.\nLeft:\n1. Host runs it.\n2. triage verifies.\n\nWhat it is: a test.",
      status: "todo",
      project: "",
      egregoreProjectId: "",
      assignee: { type: "user", id: "operator" },
      metadata: {},
      updatedAt: 20,
    }, {
      id: "someone-else",
      title: "Not Host's ticket",
      description: "",
      status: "todo",
      project: "",
      egregoreProjectId: "",
      assignee: { type: "user", id: "triage" },
      metadata: {},
      updatedAt: 20,
    }]);
    projectIntegrations.push({
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board", contract: "lens.project-action-board", version: 1, title: "Action Board",
        goToLabel: "Go to Action Board", Render: () => null,
        open: () => ({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} }),
        actionItems: { getSnapshot: () => [], subscribe: () => () => undefined, refresh: mockActionSourceRefresh },
        ticketReview: { Description: ({ text }: { text: string }) => <p>{text}</p> },
      },
    });
    render(homeSurface());
    const row = await screen.findByRole("button", { name: /Action Board, Host: test the r8g build/ });
    expect(screen.queryByText("Not Host's ticket")).toBeNull();
    fireEvent.click(row);
    const brief = await screen.findByTestId("project-need-brief");
    expect(brief.textContent).toContain("READY. Lens-only.");
    expect(within(brief).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Host runs it.", "triage verifies."]);
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send back" })).toBeNull();
  });

  it("offers Go and Later rather than ordinary Done for dated unscoped install requests", async () => {
    mockActionSourceRefresh.mockResolvedValue([{
      id: "host-dated-install",
      ref: "T-542",
      title: "Host: install r8g package",
      description: "Context.\n\nNow (2026-11-29 ~13:00): Install r8g package\nLeft:\n1. Verify version.",
      status: "todo",
      project: "",
      egregoreProjectId: "",
      assignee: { type: "user", id: "operator" },
      scheduledStart: "2026-11-29T13:00",
      metadata: {},
      updatedAt: 20,
    }]);
    projectIntegrations.push({
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board", contract: "lens.project-action-board", version: 1, title: "Action Board",
        goToLabel: "Go to Action Board", Render: () => null,
        open: () => ({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} }),
        actionItems: { getSnapshot: () => [], subscribe: () => () => undefined, refresh: mockActionSourceRefresh },
        ticketReview: { Description: ({ text }: { text: string }) => <p>{text}</p> },
      },
    });
    render(homeSurface());
    const row = await screen.findByRole("button", { name: /Action Board, Host: install r8g package/ });
    fireEvent.click(row);
    expect(await screen.findByRole("button", { name: "Go" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Later" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  });

  it("keeps Needs you hidden until an item is available even on a stale Board", async () => {
    mockListProjects.mockResolvedValue({ projects: [] });
    mockActionSourceRefresh.mockRejectedValue(new Error("Board offline"));
    projectIntegrations.push({
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board", contract: "lens.project-action-board", version: 1, title: "Action Board",
        goToLabel: "Go to Action Board", Render: () => null,
        open: () => ({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} }),
        actionItems: {
          getSnapshot: () => [],
          subscribe: () => () => undefined,
          refresh: mockActionSourceRefresh,
          readStatus: () => ({ state: "stale", error: "Board offline" }),
        },
      },
    });
    render(homeSurface());
    await waitFor(() => expect(mockActionSourceRefresh).toHaveBeenCalled());
    expect(screen.queryByRole("heading", { name: /Needs you/ })).toBeNull();
    expect(screen.queryByText("Nothing needs you")).toBeNull();
    expect(screen.queryByText("Waiting for project activity")).toBeNull();
  });

  it("recovers Needs you when an initial stale Action Board read is followed by a current subscription snapshot", async () => {
    let stale = true;
    let items: Array<Record<string, unknown>> = [];
    const listeners = new Set<() => void>();
    mockActionSourceRefresh.mockRejectedValueOnce(new Error("Board offline"));
    projectIntegrations.push({
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board", contract: "lens.project-action-board", version: 1, title: "Action Board",
        goToLabel: "Go to Action Board", Render: () => null,
        open: () => ({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} }),
        actionItems: {
          getSnapshot: () => items,
          subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
          refresh: mockActionSourceRefresh,
          readStatus: () => (stale ? { state: "stale", error: "Board offline" } : { state: "current" }),
        },
        ticketReview: { Description: ({ text }: { text: string }) => <p>{text}</p> },
      },
    });
    render(homeSurface());
    await waitFor(() => expect(mockActionSourceRefresh).toHaveBeenCalled());
    expect(screen.queryByText("Waiting for project activity")).toBeNull();

    stale = false;
    items = [{
      id: "host-recovered",
      ref: "T-548",
      title: "Host: recovered ticket",
      description: "Now: READY.",
      status: "todo",
      project: "",
      egregoreProjectId: "",
      assignee: { type: "user", id: "operator" },
      metadata: {},
      updatedAt: 30,
    }];
    act(() => listeners.forEach((fn) => fn()));
    expect(await screen.findByRole("button", { name: /Action Board, Host: recovered ticket/ })).toBeTruthy();
  });

  it("drops global project provenance and retained openLane projectId while project inventory refresh is pending or fails", async () => {
    const openLane = vi.fn();
    waiting.rows = [{
      key: "inv-q1",
      kind: "question",
      title: "Which strategy",
      openedAtMs: 1000,
      projectId: null,
      runtimeLink: { kind: "nexus-agent", source: "http://gw", targetId: "a_planner" },
      agent: { name: "Planner", harnessLabel: "Claude" },
      openLane,
      control: {
        id: "inv-q1", key: "inv-q1", purpose: "elicitation_form", targetId: "planner", sessionId: "s_planner",
        audience: "user", instructions: "Which strategy", placement: "dock", allowedActions: ["accept"],
        metadata: {}, resolution: null, respond: vi.fn(async () => {}),
      },
    }];
    const projectA = { id: "project-1", name: "Project A", status: "active", created_at: 1, updated_at: 1, session_count: 0 };
    const projectB = { id: "project-2", name: "Project B", status: "archived", created_at: 1, updated_at: 1, session_count: 0 };
    let releasePendingList!: (v: { projects: Array<typeof projectA> }) => void;
    mockListProjects
      .mockResolvedValueOnce({ projects: [projectA, projectB] })
      .mockImplementationOnce(() => new Promise((resolve) => { releasePendingList = resolve; }))
      .mockRejectedValueOnce(new Error("List offline"));
    mockGetProject.mockImplementation(async (id: string) => ({
      project: { id, name: id === "project-1" ? "Project A" : "Project B", description: "", trust_policy: { default_resource_trust: "trusted" } },
      resources: [],
      runtime_links: [{
        id: `link-${id}`, project_id: id, kind: "nexus-agent", source: "http://gw", target_id: "a_planner",
        role: "member", metadata: {}, created_at: 1, updated_at: 1,
      }],
      sessions: [],
    }));

    try {
      render(homeSurface());
      const queue = await screen.findByRole("region", { name: "Agents waiting" });
      await waitFor(() => expect(within(queue).getByText(/ · Project A · /)).toBeTruthy());

      // Open row and capture retained Open chat callback.
      fireEvent.click(within(queue).getByRole("button", { name: /Which strategy/ }));
      const openBtn = await within(queue).findByRole("button", { name: "Open chat with Planner" });
      const propsKey = Object.keys(openBtn).find((k) => k.startsWith("__reactProps$"))!;
      const retainedOpen = (openBtn as unknown as Record<string, { onClick: () => void }>)[propsKey]!.onClick;

      // Trigger project-list refresh (e.g. archived B restored) while list read is still pending.
      act(() => {
        window.dispatchEvent(new CustomEvent("lens:projects-refresh", { detail: { id: "project-2" } }));
      });
      await waitFor(() => expect(within(queue).queryByText(/ · Project A · /)).toBeNull());
      retainedOpen();
      expect(openLane).toHaveBeenLastCalledWith();

      // Confirmed per-project card count for Project A stays intact.
      const card = screen.getAllByRole("article").find((article) => !queue.contains(article))!;
      expect(card.textContent).toContain("Project A");
      expect(card.textContent).toContain("1");

      // Failed list read keeps global provenance cleared.
      await act(async () => releasePendingList({ projects: [projectA, projectB] }));
      await waitFor(() => expect(within(queue).getByText(/ · Project A · /)).toBeTruthy());
      act(() => {
        window.dispatchEvent(new CustomEvent("lens:projects-refresh", { detail: { id: "project-2" } }));
      });
      await waitFor(() => expect(mockListProjects).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(within(queue).queryByText(/ · Project A · /)).toBeNull());
    } finally {
      waiting.rows = [];
    }
  });

  it("never publishes provider A's inventory as current under provider B when runtime.projects switches", async () => {
    const openLane = vi.fn();
    waiting.rows = [{
      key: "prov-q1",
      kind: "question",
      title: "Which provider",
      openedAtMs: 1000,
      projectId: null,
      runtimeLink: { kind: "nexus-agent", source: "http://gw", targetId: "a_planner" },
      agent: { name: "Planner", harnessLabel: "Claude" },
      openLane,
      control: {
        id: "prov-q1", key: "prov-q1", purpose: "elicitation_form", targetId: "planner", sessionId: "s_planner",
        audience: "user", instructions: "Which provider", placement: "dock", allowedActions: ["accept"],
        metadata: {}, resolution: null, respond: vi.fn(async () => {}),
      },
    }];
    const projectA = { id: "project-1", name: "Project A", status: "active", created_at: 1, updated_at: 1, session_count: 0 };
    const projectB = { id: "project-2", name: "Project B", status: "active", created_at: 1, updated_at: 1, session_count: 0 };
    mockListProjects.mockResolvedValueOnce({ projects: [projectA] });
    let resolveB!: (v: { projects: Array<typeof projectB> }) => void;
    const listB = vi.fn(() => new Promise<{ projects: Array<typeof projectB> }>((resolve) => {
      resolveB = resolve;
    }));
    mockGetProject.mockImplementation(async (id: string) => ({
      project: { id, name: id === "project-1" ? "Project A" : "Project B", description: "", trust_policy: { default_resource_trust: "trusted" } },
      resources: [],
      runtime_links: [{
        id: `link-${id}`, project_id: id, kind: "nexus-agent", source: "http://gw", target_id: "a_planner",
        role: "member", metadata: {}, created_at: 1, updated_at: 1,
      }],
      sessions: [],
    }));

    const view = render(homeSurface());
    const originalRuntime = runtimeStub.current as Record<string, any>;
    try {
      const queue = await screen.findByRole("region", { name: "Agents waiting" });
      await waitFor(() => expect(within(queue).getByText(/ · Project A · /)).toBeTruthy());
      expect(screen.getByLabelText("1 active projects")).toBeTruthy();

      // Switch runtime.projects from provider A to provider B while B's inventory read is still pending.
      runtimeStub.current = {
        ...originalRuntime,
        projects: {
          ...originalRuntime.projects,
          list: listB,
        },
      };
      view.rerender(homeSurface());
      await waitFor(() => expect(listB).toHaveBeenCalledTimes(1));
      expect(within(queue).queryByText(/ · Project A · /)).toBeNull();
      expect(screen.queryByLabelText("1 active projects")).toBeNull();

      await act(async () => resolveB({ projects: [projectB] }));
      await waitFor(() => expect(within(queue).getByText(/ · Project B · /)).toBeTruthy());
    } finally {
      runtimeStub.current = originalRuntime;
      waiting.rows = [];
    }
  });

  function homeSurface() {
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    return (
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: false },
            session: { available: false },
          },
          params: {},
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: {} } as any}
        updateParams={mockUpdateParams}
      />
    );
  }

  function blockedAction(id: string, title: string) {
    return {
      id,
      title,
      description: "",
      status: "blocked",
      project: "Egregore",
      egregoreProjectId: "project-1",
      assignee: { type: "user", id: "operator" },
      metadata: {},
      updatedAt: 20,
    };
  }

  function actionBoardIntegration(actionItems: Record<string, unknown>) {
    return {
      extension: { id: "lens.action-board" },
      integration: {
        id: "action-board",
        contract: "lens.project-action-board",
        version: 1,
        title: "Action Board",
        goToLabel: "Go to Action Board",
        Render: () => null,
        open: () => ({ extensionId: "lens.action-board", surfaceId: "action-board", params: {} }),
        actionItems,
      },
    };
  }

  it("follows an Action Board store notification without refreshing itself", async () => {
    let snapshot = [blockedAction("action-1", "First blocker")];
    const listeners = new Set<() => void>();
    mockActionSourceRefresh.mockImplementation(async () => snapshot);
    projectIntegrations.push(
      actionBoardIntegration({
        getSnapshot: () => snapshot,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        refresh: mockActionSourceRefresh,
      }),
    );

    render(homeSurface());
    expect(await screen.findByRole("heading", { name: "First blocker" })).toBeTruthy();

    snapshot = [blockedAction("action-2", "Second blocker")];
    act(() => {
      for (const listener of listeners) listener();
    });

    expect(await screen.findByRole("heading", { name: "Second blocker" })).toBeTruthy();
    expect(screen.queryByText("First blocker")).toBeNull();
    expect(mockActionSourceRefresh).toHaveBeenCalledOnce();
  });

  it("drops a refresh held across an Action Board source change", async () => {
    let releaseStale: (items: unknown[]) => void = () => undefined;
    const stale = new Promise<unknown[]>((resolve) => {
      releaseStale = resolve;
    });
    projectIntegrations.push(
      actionBoardIntegration({
        getSnapshot: () => [],
        subscribe: () => () => undefined,
        refresh: () => stale,
      }),
    );
    render(homeSurface());
    expect(await screen.findByRole("heading", { name: "Projects Center" })).toBeTruthy();

    projectIntegrations.splice(0);
    projectIntegrations.push(
      actionBoardIntegration({
        getSnapshot: () => [blockedAction("current", "Current source blocker")],
        subscribe: () => () => undefined,
        refresh: async () => [blockedAction("current", "Current source blocker")],
      }),
    );
    act(() => {
      extensionRegistry.revision += 1;
      for (const listener of extensionRegistry.listeners) listener();
    });
    expect(await screen.findByRole("heading", { name: "Current source blocker" })).toBeTruthy();

    await act(async () => {
      releaseStale([blockedAction("stale", "Stale source blocker")]);
      await stale;
    });
    expect(screen.queryByText("Stale source blocker")).toBeNull();
    expect(screen.getByRole("heading", { name: "Current source blocker" })).toBeTruthy();
  });

  it("updates a mounted contributed widget when the extension registry changes", async () => {
    mockGetProject.mockResolvedValue({
      project: {
        id: "project-1",
        name: "Egregore",
        description: "",
        trust_policy: { default_resource_trust: "trusted" },
      },
      resources: [],
      runtime_links: [],
      sessions: [],
    });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId: "project-1" },
            session: { available: false },
          },
          params: { projectId: "project-1" },
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />,
    );
    const missing = await screen.findByRole("region", { name: "Agents and channels" });
    expect(missing.textContent).toContain("lens.nexus adds this view.");

    projectIntegrations.push({
      extension: { id: "lens.nexus" },
      integration: {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Agents and channels",
        goToLabel: "Open",
        Render: () => React.createElement("div", null, "Live Nexus integration"),
        open: () => ({ extensionId: "lens.nexus", surfaceId: "nexus", params: {} }),
      },
    });
    act(() => {
      extensionRegistry.revision += 1;
      for (const listener of extensionRegistry.listeners) listener();
    });

    const live = await screen.findByRole("region", { name: "Agents and channels" });
    expect(within(live).getByText("Live Nexus integration")).toBeTruthy();
    expect(live.textContent).not.toContain("lens.nexus adds this view.");
  });

  it("joins Back/Forward: a tab or page change records the Control Center's place; a restore applies it without recording (C-005)", async () => {
    mockGetProject.mockResolvedValue({
      project: { id: "project-1", name: "Egregore", color: "", purpose: "", description: "", trust_policy: { default_resource_trust: "trusted" } },
      resources: [], runtime_links: [], sessions: [],
    });
    mockRecord.mockClear();
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId: "project-1" },
            session: { available: false },
          },
          params: { projectId: "project-1" },
          identity: { surfaceId: "cc-main", kind: "extension" },
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />,
    );
    const nerve = await screen.findByRole("tab", { name: "Nerve Center" });
    expect(mockRecord).not.toHaveBeenCalled();
    // Derivation sees the default view as no sub-view.
    expect(extensionSubViewFor("cc-main")).toBeNull();
    // Realizing a default Overview when the newly mounted project already shows it
    // must not swallow a later deliberate Overview visit.
    act(() => requestExtensionSubView({ extensionId: "lens.projects", extensionSurfaceId: "projects-dashboard", params: { projectId: "project-1" } }));
    fireEvent.click(nerve);
    expect(mockRecord).toHaveBeenLastCalledWith(expect.objectContaining({ subView: { tab: "nerve-center" } }));
    mockRecord.mockClear();
    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    // The default view records no sub-view but still names its seat.
    expect(mockRecord).toHaveBeenLastCalledWith({
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      params: { projectId: "project-1" },
      surfaceId: "cc-main",
    });
    fireEvent.click(nerve);
    expect(mockRecord).toHaveBeenLastCalledWith({
      kind: "extension-surface",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      params: { projectId: "project-1" },
      subView: { tab: "nerve-center" },
      surfaceId: "cc-main",
    });
    expect(extensionSubViewFor("cc-main"))
      .toEqual({ tab: "nerve-center" });
    // Back to Overview (as navigation realizes it): applied, not recorded.
    mockRecord.mockClear();
    act(() => requestExtensionSubView({ extensionId: "lens.projects", extensionSurfaceId: "projects-dashboard", params: { projectId: "project-1" } }));
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    expect(mockRecord).not.toHaveBeenCalled();
    // Forward to Decisions: applied, not recorded. Another project's request is not taken.
    act(() => requestExtensionSubView({ extensionId: "lens.projects", extensionSurfaceId: "projects-dashboard", params: { projectId: "project-2" }, subView: { tab: "threads" } }));
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    act(() => requestExtensionSubView({ extensionId: "lens.projects", extensionSurfaceId: "projects-dashboard", params: { projectId: "project-1" }, subView: { tab: "decisions" } }));
    expect(screen.getByRole("tab", { name: /^Decisions/ }).getAttribute("aria-selected")).toBe("true");
    expect(mockRecord).not.toHaveBeenCalled();
    // A user change after a restore records again.
    fireEvent.click(screen.getByRole("tab", { name: /comment threads/i }));
    expect(mockRecord).toHaveBeenLastCalledWith(expect.objectContaining({ subView: { tab: "threads" } }));
  });

  it("keeps the same pane and project on the recorded tab across a renderer remount without rewriting history", async () => {
    inspectWidgets = false;
    mockGetProject.mockImplementation(async id => ({
      project: { id, name: id, color: "", purpose: "", description: "", trust_policy: { default_resource_trust: "trusted" } },
      resources: [], runtime_links: [], sessions: [],
    }));
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    let snapshot: Record<string, unknown> = {};
    const instanceState = {
      get snapshot() { return snapshot; },
      patch: vi.fn((next: Record<string, unknown>) => { snapshot = { ...snapshot, ...next }; }),
    };
    const pane = (key: number, projectId = "project-1") => (
      <Surface key={key}
        contract={{
          instanceState,
          identity: { surfaceId: "cc-remount", kind: "extension" },
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: { layout: { available: true, openSurface: mockOpenSurface }, project: { available: true, projectId }, session: { available: false } },
          params: { projectId },
        }}
        extension={{ id: "lens.projects" }}
        pane={{ params: { projectId } }}
        updateParams={mockUpdateParams}
      />
    );
    const view = render(pane(1));
    fireEvent.click(await screen.findByRole("tab", { name: "Nerve Center" }));
    const head = mockRecord.mock.calls.at(-1)?.[0];
    expect(head).toMatchObject({ surfaceId: "cc-remount", subView: { tab: "nerve-center" } });
    mockRecord.mockClear();
    instanceState.patch.mockClear();
    view.rerender(pane(2));
    const nerve = await screen.findByRole("tab", { name: "Nerve Center" });
    expect(nerve.getAttribute("aria-selected")).toBe("true");
    expect(extensionSubViewFor("cc-remount")).toEqual(head.subView);
    expect(instanceState.patch).not.toHaveBeenCalled();
    expect(mockRecord).not.toHaveBeenCalled();

    // A pending Back to Overview takes precedence over the retained tab.
    view.unmount();
    const { subView: _oldPlace, ...overview } = head;
    act(() => requestExtensionSubView(overview));
    const back = render(pane(3));
    expect((await screen.findByRole("tab", { name: "Overview" })).getAttribute("aria-selected")).toBe("true");
    expect(extensionSubViewFor("cc-remount")).toBeNull();
    expect(mockRecord).not.toHaveBeenCalled();
    expect(instanceState.patch).toHaveBeenCalledTimes(1);

    // Forward may reopen a section. A remount with different parameters
    // must not apply the previous project's location.
    const section = { tab: "nerve-center", section: "plans" };
    act(() => requestExtensionSubView({ ...head, subView: section }));
    expect(extensionSubViewFor("cc-remount")).toEqual(section);
    back.rerender(pane(4));
    await screen.findByRole("tab", { name: "Nerve Center" });
    expect(extensionSubViewFor("cc-remount")).toEqual(section);
    back.rerender(pane(5, "project-2"));
    expect((await screen.findByRole("tab", { name: "Overview" })).getAttribute("aria-selected")).toBe("true");
    expect(extensionSubViewFor("cc-remount")).toBeNull();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it("restores the addressed Control Center, not its same-project split sibling", async () => {
    mockGetProject.mockResolvedValue({
      project: { id: "project-1", name: "Egregore", color: "", purpose: "", description: "", trust_policy: { default_resource_trust: "trusted" } },
      resources: [], runtime_links: [], sessions: [],
    });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    const pane = (surfaceId: string) => (
      <section aria-label={surfaceId}>
        <Surface
          contract={{
            actions: { updateParams: mockUpdateParams },
            bus: { subscribe: vi.fn(() => vi.fn()) },
            capabilities: { layout: { available: true, openSurface: mockOpenSurface }, project: { available: true, projectId: "project-1" }, session: { available: false } },
            chrome: { regionId: "main", frame: "split" },
            params: { projectId: "project-1" },
            identity: { surfaceId, kind: "extension" },
          }}
          extension={{ id: "lens.projects" }}
          pane={{ params: { projectId: "project-1" } }}
          updateParams={mockUpdateParams}
        />
      </section>
    );
    render(<>{pane("cc-first")}{pane("cc-second")}</>);
    const first = within(await screen.findByRole("region", { name: "cc-first" }));
    const second = within(await screen.findByRole("region", { name: "cc-second" }));
    const secondThreads = await second.findByRole("tab", { name: /comment threads/i });
    const request = {
      surfaceId: "cc-second",
      extensionId: "lens.projects",
      extensionSurfaceId: "projects-dashboard",
      params: { projectId: "project-1" },
      subView: { tab: "threads" },
    };
    act(() => requestExtensionSubView(request));
    expect(secondThreads.getAttribute("aria-selected")).toBe("true");
    expect(first.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    mockRecord.mockClear();
    fireEvent.click(second.getByRole("tab", { name: "Overview" }));
    expect(mockRecord).toHaveBeenLastCalledWith(expect.objectContaining({ surfaceId: "cc-second" }));
  });

  it("opens Documents as the Nerve Center tab, and no longer opens a Documents tab beside the Control Center", async () => {
    mockGetProject.mockResolvedValue({
      project: {
        id: "project-1",
        name: "Egregore",
        color: "#6ee7b7",
        purpose: "Runtime work",
        description: "",
        trust_policy: { default_resource_trust: "trusted" },
      },
      resources: [],
      sessions: [],
    });
    storageState.set("project-wiki:closed:v1", { "project-1": true });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;

    render(
      <Surface
        contract={
          {
            actions: { updateParams: mockUpdateParams },
            bus: { subscribe: vi.fn(() => vi.fn()) },
            capabilities: {
              layout: { available: true, openSurface: mockOpenSurface },
              project: { available: true, projectId: "project-1" },
              session: { available: false },
            },
            params: { projectId: "project-1" },
          } as any
        }
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "project-1" } } as any}
        updateParams={mockUpdateParams}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: /^documents$/i }));

    expect(screen.getByRole("tab", { name: "Nerve Center" }).getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByRole("heading", { level: 1, name: "Nerve Center" })).toBeTruthy();
    expect(mockOpenSurface).not.toHaveBeenCalledWith(
      expect.objectContaining({ extensionSurfaceId: "project-wiki" }),
    );
  });
});

describe("ProjectsDashboardSurface runtime link door", () => {
  type RenderProps = {
    projectId: string;
    runtimeLinks: Array<{ id: string; project_id: string }>;
    selectedId: string | null;
    onSelect(id: string): void;
    runtimeLinkActions?: {
      add(input: Record<string, unknown>): Promise<Record<string, unknown>>;
      remove(input: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
  };

  const RECEIPT = {
    id: "link-1",
    kind: "nexus-thread",
    source: "http://127.0.0.1:8765",
    targetId: "ops",
    role: "related",
    createdAt: 1,
    updatedAt: 2,
  };

  function link(id: string, projectId: string) {
    return {
      id,
      project_id: projectId,
      kind: "nexus-thread",
      source: "http://127.0.0.1:8765",
      target_id: "ops",
      role: "related",
      created_at: 1,
      updated_at: 2,
      metadata: {},
      provider_id: "lens.nexus",
      integration_id: "nexus",
    };
  }

  function projectDetail(projectId: string, runtimeLinks: unknown[] = []) {
    return {
      project: {
        id: projectId,
        name: projectId,
        description: "",
        trust_policy: { default_resource_trust: "trusted" },
      },
      resources: [],
      runtime_links: runtimeLinks,
      sessions: [],
    };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  const seen = { nexus: [] as RenderProps[], "action-board": [] as RenderProps[] };
  const opens = { nexus: vi.fn(), "action-board": vi.fn() };

  function registerIntegrations(select: { nexus?: string; "action-board"?: string } = {}) {
    for (const [id, title, contract, pluginId] of [
      ["action-board", "Action Board", "lens.project-action-board", "lens.action-board"],
      ["nexus", "Agents and channels", "lens.project-nexus", "lens.nexus"],
    ] as const) {
      projectIntegrations.push({
        extension: { id: pluginId },
        integration: {
          id,
          title,
          contract,
          version: 1,
          goToLabel: id === "nexus" ? "Open" : "Go to Action Board",
          ...(id === "nexus" ? { runtimeLinkWrite: { kinds: ["nexus-thread"] } } : {}),
          Render: (props: RenderProps) => {
            seen[id].push(props);
            const choice = select[id];
            return React.createElement(
              "button",
              { type: "button", onClick: () => choice && props.onSelect(choice) },
              `select ${id}`,
            );
          },
          open: (input: { projectId: string }) => {
            opens[id](input);
            return { extensionId: pluginId, surfaceId: id, params: { projectId: input.projectId } };
          },
        },
      });
    }
  }

  function surfaceFor(projectId: string) {
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    return (
      <Surface
        contract={{
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: true, projectId },
            session: { available: false },
          },
          params: { projectId },
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId } } as any}
        updateParams={mockUpdateParams}
      />
    );
  }

  function latest(id: "nexus" | "action-board"): RenderProps {
    return seen[id].at(-1)!;
  }

  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    mockGetProject.mockReset();
    mockListProjects.mockReset();
    mockListProjects.mockResolvedValue({ projects: [] });
    mockTo.mockReset();
    mockAddScopedRuntimeLink.mockReset();
    mockRemoveScopedRuntimeLink.mockReset();
    manager.get.mockReset();
    manager.set.mockReset();
    manager.clear.mockReset();
    storageState.clear();
    inspectWidgets = true;
    seedAgentsWidgetAdded();
    projectIntegrations.splice(0);
    seen.nexus.length = 0;
    seen["action-board"].length = 0;
    opens.nexus.mockReset();
    opens["action-board"].mockReset();
  });

  it("chooses the PM by linked row from the Nexus menu and clears the stale mark after unlink", async () => {
    const row = { ...link("agent-link", "project-1"), kind: "nexus-agent", target_id: "ace-id",
      metadata: { label: "Ace" } };
    const thread = link("thread-link", "project-1");
    const foreign = { ...row, id: "foreign-link", provider_id: "another.provider", target_id: "other", metadata: { label: "Other" } };
    let links = [row, thread, foreign];
    let state = { project_id: "project-1", revision: 1, link_set: links.map(l => l.id),
      status: "unset", link: null, vacated_from_row_id: null as string | null };
    mockGetProject.mockImplementation(async () => projectDetail("project-1", links));
    manager.get.mockImplementation(async () => state);
    const candidate = { link_row_id: row.id, target_id: row.target_id, source: row.source, kind: row.kind };
    manager.set.mockResolvedValue({ status: "committed", state: {
      ...state, status: "set", revision: 2, link: candidate,
    } });
    manager.clear.mockImplementation(async (_projectId, expected) => ({ status: "committed",
      state: { ...state, status: "unset", revision: expected.designation_revision + 1, vacated_from_row_id: null } }));
    registerIntegrations();
    const integration = projectIntegrations.at(-1)!.integration as Record<string, unknown>;
    const current = vi.fn(() => true);
    integration.projectManagerDeclaration = { kinds: ["nexus-agent"], capture: () => current };
    const { createProjectNexusIntegrationBinding } = await import(
      "../../../../plugins/lens.nexus/ui/ProjectNexusIntegration"
    );
    const snapshot = {
      status: { configured: true, connected: true, gatewayUrl: row.source },
      members: [{ name: "Ace", agentId: row.target_id, sessionId: "s-ace", agent: "codex",
        currentWork: null, presence: "online", role: null }],
      threads: [{ name: thread.target_id, members: [], lastAt: 0 }],
      runtimes: [], avatars: new Map(), conversationRevisions: {}, errors: {}, loading: false,
    };
    integration.Render = createProjectNexusIntegrationBinding({
      store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: async () => {} },
      conversationRows: async () => [],
    }).Render;
    render(surfaceFor("project-1"));

    const widget = await screen.findByRole("region", { name: "Agents and channels" });
    const header = within(widget.querySelector("header")!);
    expect(header.getByRole("button", { name: "Link an agent or channel" })).toBeTruthy();
    expect(header.queryByText("PM")).toBeNull();
    const specialist = within((await within(widget).findByText("Ace")).closest("li")!);
    const foreignRow = within(within(widget).getByText("Other").closest("li")!);
    expect(foreignRow.queryByRole("button", { name: /actions/i })).toBeNull();
    const openSpecialistMenu = () =>
      fireEvent.keyDown(specialist.getByRole("button", { name: /actions/i }), { key: "ArrowDown" });
    openSpecialistMenu();
    const make = await screen.findByRole("menuitem", { name: "Make PM" });
    current.mockReturnValueOnce(false);
    fireEvent.click(make);
    expect(manager.set).not.toHaveBeenCalled();
    openSpecialistMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Make PM" }));
    await specialist.findByText("PM");
    expect(header.queryByText("PM")).toBeNull();
    expect(manager.set).toHaveBeenCalledWith("project-1",
      { designation_revision: 1, link_set: state.link_set, eligible_kinds: ["nexus-agent"] },
      { ...candidate, evidence: { source: row.source, observed_at: expect.any(Number) } });
    expect(current).toHaveBeenCalled();

    openSpecialistMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Remove as PM" }));
    expect(manager.clear).toHaveBeenCalledWith("project-1", { designation_revision: 2, link_set: state.link_set });
    await waitFor(() => expect(specialist.queryByText("PM")).toBeNull());

    links = [thread, foreign];
    state = { ...state, revision: 5, link_set: links.map(l => l.id), vacated_from_row_id: row.id };
    act(() => window.dispatchEvent(new CustomEvent("lens:projects-refresh", { detail: { id: "project-1" } })));
    await screen.findByRole("button", { name: "Stale project manager" });
    expect(header.queryByRole("button", { name: "Stale project manager" })).toBeNull();
    const agents = within(within(widget).getByRole("region", { name: "Linked agents" }));
    fireEvent.keyDown(agents.getByRole("button", { name: "Stale project manager" }), { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Clear project manager" }));
    expect(manager.clear).toHaveBeenCalledWith("project-1", { designation_revision: 5, link_set: state.link_set });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Stale project manager" })).toBeNull());
  });

  it("writes through the declared integration's scoped door and refreshes its links", async () => {
    mockGetProject
      .mockResolvedValueOnce(projectDetail("project-1"))
      .mockResolvedValueOnce(projectDetail("project-1", [link("link-1", "project-1")]));
    mockAddScopedRuntimeLink.mockResolvedValue(RECEIPT);
    registerIntegrations();
    render(surfaceFor("project-1"));

    await waitFor(() => expect(latest("nexus")?.runtimeLinkActions).toBeTruthy());
    expect(seen["action-board"].length).toBeGreaterThan(0);
    expect(seen["action-board"].every((props) => !("runtimeLinkActions" in props))).toBe(true);

    let result: unknown;
    await act(async () => {
      result = await latest("nexus").runtimeLinkActions!.add({
        kind: "nexus-thread",
        source: "http://127.0.0.1:8765",
        targetId: "ops",
      });
    });

    expect(result).toEqual({ status: "committed", receipt: RECEIPT });
    expect(mockAddScopedRuntimeLink).toHaveBeenCalledWith(
      "project-1",
      { provider_id: "lens.nexus", integration_id: "nexus" },
      { kind: "nexus-thread", source: "http://127.0.0.1:8765", target_id: "ops" },
    );
    await waitFor(() =>
      expect(latest("nexus").runtimeLinks).toEqual([link("link-1", "project-1")]),
    );
  });

  it("retires a write whose project was switched away and applies nothing to the new project", async () => {
    const pending = deferred<typeof RECEIPT>();
    mockAddScopedRuntimeLink.mockReturnValueOnce(pending.promise);
    mockGetProject.mockImplementation(async (projectId: string) =>
      projectId === "project-2"
        ? projectDetail("project-2", [link("link-2", "project-2")])
        : projectDetail("project-1", [link("link-1", "project-1")]),
    );
    registerIntegrations();
    const view = render(surfaceFor("project-1"));
    await waitFor(() => expect(latest("nexus")?.runtimeLinks).toHaveLength(1));
    const projectOneActions = latest("nexus").runtimeLinkActions!;

    const result = projectOneActions.add({
      kind: "nexus-thread",
      source: "http://127.0.0.1:8765",
      targetId: "ops",
    });
    view.rerender(surfaceFor("project-2"));
    await waitFor(() =>
      expect(latest("nexus").runtimeLinks).toEqual([link("link-2", "project-2")]),
    );
    const projectOneReads = mockGetProject.mock.calls.filter(([id]) => id === "project-1").length;
    await act(async () => {
      pending.resolve(RECEIPT);
    });

    await expect(result).resolves.toMatchObject({
      status: "refused",
      code: "retired",
      committed: true,
    });
    expect(mockGetProject.mock.calls.filter(([id]) => id === "project-1")).toHaveLength(
      projectOneReads,
    );
    expect(latest("nexus").runtimeLinks).toEqual([link("link-2", "project-2")]);
    expect(latest("nexus").runtimeLinkActions).not.toBe(projectOneActions);
  });

  it("opens with the project's runtime links and only for a selected link of this project", async () => {
    mockGetProject.mockResolvedValue(projectDetail("project-1", [link("link-1", "project-1")]));
    registerIntegrations({ nexus: "link-1", "action-board": "action-9" });
    render(surfaceFor("project-1"));
    await waitFor(() => expect(latest("nexus")?.runtimeLinks).toHaveLength(1));

    fireEvent.click(screen.getByRole("button", { name: "select nexus" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Agents and channels" }));
    expect(opens.nexus).toHaveBeenCalledWith({
      projectId: "project-1",
      selectedId: "link-1",
      runtimeLinks: [link("link-1", "project-1")],
    });
    expect(mockTo).toHaveBeenCalledWith(
      expect.objectContaining({ extensionId: "lens.nexus", extensionSurfaceId: "nexus" }),
    );

    fireEvent.click(screen.getByRole("button", { name: "select action-board" }));
    fireEvent.click(screen.getByRole("button", { name: "Go to Action Board" }));
    expect(opens["action-board"]).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "project-1", selectedId: "action-9" }),
    );
  });

  it("does not open a Nexus selection that is not a link of the rendered project", async () => {
    mockGetProject.mockResolvedValue(projectDetail("project-1", [link("link-1", "project-1")]));
    registerIntegrations({ nexus: "ops" });
    render(surfaceFor("project-1"));
    await waitFor(() => expect(latest("nexus")?.runtimeLinks).toHaveLength(1));

    fireEvent.click(screen.getByRole("button", { name: "select nexus" }));
    const goTo = screen.getByRole("button", { name: "Open Agents and channels" }) as HTMLButtonElement;
    expect(goTo.disabled).toBe(true);
    fireEvent.click(goTo);
    expect(opens.nexus).not.toHaveBeenCalled();
    expect(mockTo).not.toHaveBeenCalled();
  });

  it("passes the provider's bounded title through navigation and none for Action Board", async () => {
    mockGetProject.mockResolvedValue(projectDetail("project-1", [link("link-1", "project-1")]));
    registerIntegrations({ nexus: "link-1", "action-board": "action-9" });
    const nexus = projectIntegrations.find(
      (entry) => (entry.integration as { id: string }).id === "nexus",
    ) as { integration: { open: unknown } };
    nexus.integration.open = (input: { projectId: string }) => ({
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      params: { projectId: input.projectId },
      title: "  triage\u0007 ",
    });
    render(surfaceFor("project-1"));
    await waitFor(() => expect(latest("nexus")?.runtimeLinks).toHaveLength(1));

    fireEvent.click(screen.getByRole("button", { name: "select nexus" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Agents and channels" }));
    expect(mockTo).toHaveBeenLastCalledWith({
      kind: "extension-surface",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      params: { projectId: "project-1" },
      title: "triage",
    });

    fireEvent.click(screen.getByRole("button", { name: "select action-board" }));
    fireEvent.click(screen.getByRole("button", { name: "Go to Action Board" }));
    expect(mockTo.mock.calls.at(-1)?.[0]).not.toHaveProperty("title");
    expect(mockTo.mock.calls.at(-1)?.[0]).toMatchObject({ extensionId: "lens.action-board" });
  });

  const ADD_INPUT = { kind: "nexus-thread", source: "http://127.0.0.1:8765", targetId: "ops" };

  function nexusRender(Render: (props: RenderProps) => React.ReactNode) {
    const entry = projectIntegrations.find(
      (candidate) => (candidate.integration as { id: string }).id === "nexus",
    ) as { integration: { Render: unknown } };
    entry.integration.Render = Render;
  }

  it("keeps a retained writer retired after a project ABA and after unmount", async () => {
    mockGetProject.mockImplementation(async (id: string) => projectDetail(id));
    mockAddScopedRuntimeLink.mockResolvedValue(RECEIPT);
    registerIntegrations();
    const view = render(surfaceFor("project-1"));
    await waitFor(() => expect(latest("nexus")?.runtimeLinkActions).toBeTruthy());
    const original = latest("nexus").runtimeLinkActions!;
    view.rerender(surfaceFor("project-2"));
    view.rerender(surfaceFor("project-1"));
    await expect(original.add(ADD_INPUT)).resolves.toMatchObject({
      code: "retired",
      committed: false,
    });
    const current = latest("nexus").runtimeLinkActions!;
    view.unmount();
    await expect(current.add(ADD_INPUT)).resolves.toMatchObject({
      code: "retired",
      committed: false,
    });
    expect(mockAddScopedRuntimeLink).not.toHaveBeenCalled();
  });

  it("retires the old project's writer before a descendant layout cleanup runs on a project change", async () => {
    mockGetProject.mockImplementation(async (id: string) => projectDetail(id));
    mockAddScopedRuntimeLink.mockResolvedValue(RECEIPT);
    registerIntegrations();
    let cleanupResult: Promise<Record<string, unknown>> | undefined;
    nexusRender(function Probe(props: RenderProps) {
      React.useLayoutEffect(
        () => () => {
          cleanupResult = props.runtimeLinkActions!.add(ADD_INPUT);
        },
        [props.projectId],
      );
      return null;
    });
    const view = render(surfaceFor("project-1"));
    await waitFor(() => expect(mockGetProject).toHaveBeenCalledWith("project-1"));
    view.rerender(surfaceFor("project-2"));
    await expect(cleanupResult).resolves.toMatchObject({ code: "retired", committed: false });
    expect(mockAddScopedRuntimeLink).not.toHaveBeenCalled();
  });

  it("retires the old project's writer before the new project's descendant layout setup runs", async () => {
    mockGetProject.mockImplementation(async (id: string) => projectDetail(id));
    mockAddScopedRuntimeLink.mockResolvedValue(RECEIPT);
    registerIntegrations();
    let retained: RenderProps["runtimeLinkActions"];
    let lateResult: Promise<Record<string, unknown>> | undefined;
    nexusRender(function Probe(props: RenderProps) {
      React.useLayoutEffect(() => {
        if (props.projectId === "project-1") retained = props.runtimeLinkActions;
        else lateResult = retained!.add(ADD_INPUT);
      }, [props.projectId]);
      return React.createElement("span", { "data-testid": "current-project" }, props.projectId);
    });
    const view = render(surfaceFor("project-1"));
    await waitFor(() => expect(mockGetProject).toHaveBeenCalledWith("project-1"));
    view.rerender(surfaceFor("project-2"));
    expect(screen.getByTestId("current-project").textContent).toBe("project-2");
    expect(mockAddScopedRuntimeLink).not.toHaveBeenCalled();
    await expect(lateResult).resolves.toMatchObject({ code: "retired", committed: false });
  });

  it("retires the writer before a descendant layout cleanup runs when the surface unmounts", async () => {
    mockGetProject.mockImplementation(async (id: string) => projectDetail(id));
    mockAddScopedRuntimeLink.mockResolvedValue(RECEIPT);
    registerIntegrations();
    let cleanupResult: Promise<Record<string, unknown>> | undefined;
    nexusRender(function Probe(props: RenderProps) {
      React.useLayoutEffect(
        () => () => {
          cleanupResult = props.runtimeLinkActions!.add(ADD_INPUT);
        },
        [props.runtimeLinkActions],
      );
      return null;
    });
    const view = render(surfaceFor("project-1"));
    await waitFor(() => expect(mockGetProject).toHaveBeenCalledWith("project-1"));
    view.unmount();
    await expect(cleanupResult).resolves.toMatchObject({ code: "retired", committed: false });
    expect(mockAddScopedRuntimeLink).not.toHaveBeenCalled();
  });

  it("keeps the shown visit live when a render for another project never commits", async () => {
    mockGetProject.mockImplementation(async (id: string) => projectDetail(id));
    mockAddScopedRuntimeLink.mockResolvedValue(RECEIPT);
    registerIntegrations();
    const never = new Promise<never>(() => undefined);
    let retained: RenderProps["runtimeLinkActions"];
    nexusRender(function Probe(props: RenderProps) {
      // Suspending forever leaves the project-2 render uncommitted.
      if (props.projectId === "project-2") throw never;
      retained = props.runtimeLinkActions;
      return React.createElement("span", { "data-testid": "current-project" }, props.projectId);
    });
    let showProject: (projectId: string) => void = () => undefined;
    function Host() {
      const [projectId, setProjectId] = React.useState("project-1");
      showProject = setProjectId;
      return <>{surfaceFor(projectId)}<SuspendVisit projectId={projectId} /></>;
    }
    function SuspendVisit({ projectId }: { projectId: string }) {
      if (projectId === "project-2") throw never;
      return null;
    }
    render(
      <React.Suspense fallback="loading">
        <Host />
      </React.Suspense>,
    );
    await waitFor(() => expect(retained).toBeTruthy());
    act(() => {
      React.startTransition(() => showProject("project-2"));
    });
    expect(screen.getByTestId("current-project").textContent).toBe("project-1");

    await expect(retained!.add(ADD_INPUT)).resolves.toMatchObject({ status: "committed" });
    expect(mockAddScopedRuntimeLink).toHaveBeenCalledWith(
      "project-1",
      { provider_id: "lens.nexus", integration_id: "nexus" },
      expect.objectContaining({ target_id: "ops" }),
    );
  });

  it("never lets an older project read overwrite a newer committed readback", async () => {
    const initial = deferred<ReturnType<typeof projectDetail>>();
    mockGetProject
      .mockReturnValueOnce(initial.promise)
      .mockResolvedValue(projectDetail("project-1", [link("link-1", "project-1")]));
    mockAddScopedRuntimeLink.mockResolvedValue(RECEIPT);
    registerIntegrations();
    render(surfaceFor("project-1"));
    await waitFor(() => expect(latest("nexus")?.runtimeLinkActions).toBeTruthy());
    await act(async () => {
      await latest("nexus").runtimeLinkActions!.add(ADD_INPUT);
    });
    expect(latest("nexus").runtimeLinks).toHaveLength(1);

    await act(async () => {
      initial.resolve(projectDetail("project-1"));
    });
    expect(latest("nexus").runtimeLinks).toHaveLength(1);
  });

  it("removes the previous project's trackers and runtime links while the next project loads", async () => {
    mockGetProject
      .mockResolvedValueOnce(projectDetail("project-1", [link("first-link", "project-1")]))
      .mockReturnValueOnce(deferred<ReturnType<typeof projectDetail>>().promise);
    const digest = {
      project_id: "project-1", project_name: "First", summary: "", updated_at: 1,
      running_sessions: 0, idle_sessions: 0, open_actions: 0, in_progress_actions: 0,
      waiting_on_user: 0, draft_plans: 1, open_plan_comments: 0, sessions: [], actions: [],
      docs: [{ kind: "plans", slug: "first-plan", title: "First project plan" }],
    };
    vi.mocked(projectStatusDigest)
      .mockResolvedValueOnce(digest)
      .mockReturnValueOnce(deferred<typeof digest>().promise);
    registerIntegrations();
    const view = render(surfaceFor("project-1"));
    await screen.findByRole("button", { name: "First project plan" });
    expect(latest("nexus").runtimeLinks).toHaveLength(1);

    view.rerender(surfaceFor("project-2"));
    expect(screen.queryByRole("button", { name: "First project plan" })).toBeNull();
    expect(latest("nexus").runtimeLinks).toEqual([]);
  });

  it("drops a project read that resolves after the project switched", async () => {
    const projectOneRead = deferred<ReturnType<typeof projectDetail>>();
    mockGetProject.mockImplementation((id: string) =>
      id === "project-1"
        ? projectOneRead.promise
        : Promise.resolve(projectDetail("project-2", [link("link-2", "project-2")])),
    );
    registerIntegrations();
    const view = render(surfaceFor("project-1"));
    await waitFor(() => expect(mockGetProject).toHaveBeenCalledWith("project-1"));
    view.rerender(surfaceFor("project-2"));
    await waitFor(() =>
      expect(latest("nexus").runtimeLinks).toEqual([link("link-2", "project-2")]),
    );
    await act(async () => {
      projectOneRead.resolve(projectDetail("project-1", [link("link-1", "project-1")]));
    });
    expect(latest("nexus").projectId).toBe("project-2");
    expect(latest("nexus").runtimeLinks).toEqual([link("link-2", "project-2")]);
  });

  it("drops project-scoped runtime-link provenance while a detail refresh is pending or fails", async () => {
    const openLane = vi.fn();
    waiting.rows = [{
      key: "pending-q1",
      kind: "question",
      title: "Choose strategy",
      openedAtMs: 1000,
      projectId: null,
      runtimeLink: { kind: "nexus-thread", source: "http://127.0.0.1:8765", targetId: "ops" },
      agent: { name: "Planner", harnessLabel: "Claude" },
      openLane,
      control: {
        id: "pending-q1", key: "pending-q1", purpose: "elicitation_form", targetId: "planner", sessionId: "s_planner",
        audience: "user", instructions: "Choose strategy", placement: "dock", allowedActions: ["accept"],
        metadata: {}, resolution: null, respond: vi.fn(async () => {}),
      },
    }];
    const pendingRefresh = deferred<ReturnType<typeof projectDetail>>();
    mockGetProject
      .mockResolvedValueOnce(projectDetail("project-1", [link("link-1", "project-1")]))
      .mockReturnValueOnce(pendingRefresh.promise)
      .mockRejectedValueOnce(new Error("Detail read failed"));
    registerIntegrations();
    inspectWidgets = false;
    try {
      render(surfaceFor("project-1"));
      const row = await screen.findByRole("heading", { name: "Choose strategy" });
      expect(row).toBeTruthy();
      const openBtn = await screen.findByRole("button", { name: "Open chat with Planner" });
      const propsKey = Object.keys(openBtn).find((k) => k.startsWith("__reactProps$"))!;
      const retainedOpen = (openBtn as unknown as Record<string, { onClick: () => void }>)[propsKey]!.onClick;

      // Refresh begins (pending): project-scoped queue immediately drops stale link provenance,
      // and retained Open falls back to global lane without removed projectId.
      act(() => {
        window.dispatchEvent(new CustomEvent("lens:projects-refresh", { detail: { id: "project-1" } }));
      });
      retainedOpen();
      expect(openLane).toHaveBeenLastCalledWith();
      await waitFor(() => expect(screen.queryByRole("heading", { name: "Choose strategy" })).toBeNull());

      // Refresh completes with link -> restored; then failed refresh clears stale link provenance again.
      await act(async () => pendingRefresh.resolve(projectDetail("project-1", [link("link-1", "project-1")])));
      expect(await screen.findByRole("heading", { name: "Choose strategy" })).toBeTruthy();
      act(() => {
        window.dispatchEvent(new CustomEvent("lens:projects-refresh", { detail: { id: "project-1" } }));
      });
      await waitFor(() => expect(mockGetProject).toHaveBeenCalledTimes(3));
      await waitFor(() => expect(screen.queryByRole("heading", { name: "Choose strategy" })).toBeNull());
    } finally {
      waiting.rows = [];
    }
  });

  it("ignores a late folder-link completion from project A after switching to project B so B's detail and Needs you stay current", async () => {
    const openLane = vi.fn();
    waiting.rows = [{
      key: "b-q1",
      kind: "question",
      title: "Choose strategy B",
      openedAtMs: 1000,
      projectId: null,
      runtimeLink: { kind: "nexus-thread", source: "http://127.0.0.1:8765", targetId: "ops" },
      agent: { name: "Planner", harnessLabel: "Claude" },
      openLane,
      control: {
        id: "b-q1", key: "b-q1", purpose: "elicitation_form", targetId: "planner", sessionId: "s_planner",
        audience: "user", instructions: "Choose strategy B", placement: "dock", allowedActions: ["accept"],
        metadata: {}, resolution: null, respond: vi.fn(async () => {}),
      },
    }];
    const linkDeferred = deferred<{ status: "linked"; resource: { id: string; kind: string; path: string; label: string; trust: string; role: string } }>();
    mockLinkFolder.mockReturnValueOnce(linkDeferred.promise);
    mockGetProject.mockImplementation(async (id: string) =>
      id === "project-2"
        ? projectDetail("project-2", [link("link-2", "project-2")])
        : projectDetail("project-1", []),
    );
    storageState.set("overview:shown:v1:project-2", ["agents", "needs-you"]);
    registerIntegrations();
    try {
      const view = render(surfaceFor("project-1"));
      const disclosure = screen.queryByText("Folders", { selector: "summary" });
      if (disclosure) fireEvent.click(disclosure);
      const repos = await screen.findByRole("region", { name: "Folders" });
      fireEvent.click(within(repos).getByRole("button", { name: "Link folder" }));
      const input = within(repos).getByRole("textbox", { name: "Folder path" });
      fireEvent.change(input, { target: { value: "/home/u/Projects/egregore" } });
      fireEvent.submit(input.closest("form")!);
      await waitFor(() => expect(mockLinkFolder).toHaveBeenCalledWith("project-1", "/home/u/Projects/egregore"));

      // Switch to project B and wait for B's detail + linked Needs you row to settle.
      view.rerender(surfaceFor("project-2"));
      const rowB = await screen.findByRole("button", { name: /Choose strategy B/ });
      expect(rowB).toBeTruthy();
      const getCallsBeforeLateA = mockGetProject.mock.calls.length;

      // Project A's folder link resolves late: must NOT re-read A or retire B's valid detail.
      await act(async () => {
        linkDeferred.resolve({
          status: "linked",
          resource: { id: "r1", kind: "folder", path: "/home/u/Projects/egregore", label: "egregore", trust: "trusted", role: "workspace" },
        });
      });
      expect(mockGetProject.mock.calls.slice(getCallsBeforeLateA)).toEqual([]);
      expect(screen.getByRole("button", { name: /Choose strategy B/ })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /Choose strategy B/ }));
      fireEvent.click(await screen.findByRole("button", { name: "Open in the side panel" }));
      expect(openLane).toHaveBeenCalledExactlyOnceWith("project-2");
    } finally {
      waiting.rows = [];
    }
  });

  it("refuses a late Browse folder link after switching A -> B -> A before pickFolderPath resolves", async () => {
    const pickDeferred = deferred<string | null>();
    const pickCallsBefore = vi.mocked(pickFolderPath).mock.calls.length;
    vi.mocked(pickFolderPath).mockReturnValueOnce(pickDeferred.promise as never);
    mockGetProject.mockImplementation(async (id: string) => projectDetail(id, []));
    registerIntegrations();

    const view = render(surfaceFor("project-1"));
    const disclosure = screen.queryByText("Folders", { selector: "summary" });
    if (disclosure) fireEvent.click(disclosure);
    const repos = await screen.findByRole("region", { name: "Folders" });
    fireEvent.click(within(repos).getByRole("button", { name: "Link folder" }));
    fireEvent.click(within(repos).getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(pickFolderPath).toHaveBeenCalledTimes(pickCallsBefore + 1));

    // Switch A -> B -> A before pickFolderPath resolves.
    view.rerender(surfaceFor("project-2"));
    await waitFor(() => expect(mockGetProject).toHaveBeenCalledWith("project-2"));
    view.rerender(surfaceFor("project-1"));
    await waitFor(() => expect(mockGetProject).toHaveBeenLastCalledWith("project-1"));

    const linkCallsBefore = mockLinkFolder.mock.calls.length;
    await act(async () => pickDeferred.resolve("/home/u/late-picked-folder"));
    expect(mockLinkFolder).toHaveBeenCalledTimes(linkCallsBefore);
  });

  it("links a folder chosen via Browse when the project visit stays current", async () => {
    vi.mocked(pickFolderPath).mockResolvedValueOnce("/home/u/same-visit-folder");
    mockLinkFolder.mockResolvedValueOnce({
      status: "linked",
      resource: { id: "r1", kind: "folder", path: "/home/u/same-visit-folder", label: "same-visit-folder", trust: "trusted", role: "workspace" },
    });
    mockGetProject.mockResolvedValue(projectDetail("project-1", []));
    registerIntegrations();

    render(surfaceFor("project-1"));
    const disclosure = screen.queryByText("Folders", { selector: "summary" });
    if (disclosure) fireEvent.click(disclosure);
    const repos = await screen.findByRole("region", { name: "Folders" });
    const readsBefore = mockGetProject.mock.calls.length;
    fireEvent.click(within(repos).getByRole("button", { name: "Link folder" }));
    fireEvent.click(within(repos).getByRole("button", { name: "Browse…" }));

    await waitFor(() => expect(mockLinkFolder).toHaveBeenCalledWith("project-1", "/home/u/same-visit-folder"));
    await waitFor(() => expect(mockGetProject.mock.calls.length).toBeGreaterThan(readsBefore));
  });

  it("keeps Projects Center project selection in-pane when docked in the right rail", async () => {
    mockGetProject.mockResolvedValue(projectDetail("project-1", []));
    mockListProjects.mockResolvedValue({
      projects: [
        {
          id: "project-1",
          name: "Alpha Project",
          color: "#4f8ef7",
          description: "Alpha",
          status: "active",
          session_count: 1,
          resource_count: 0,
        },
      ],
    });
    const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
    render(
      <Surface
        contract={{
          active: true,
          chrome: { regionId: "right", frame: "tile" },
          actions: { updateParams: mockUpdateParams },
          bus: { subscribe: vi.fn(() => vi.fn()) },
          capabilities: {
            layout: { available: true, openSurface: mockOpenSurface },
            project: { available: false },
            session: { available: false },
          },
          params: {},
        } as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ id: "home-right", slot: "right", params: {} } as any}
        updateParams={mockUpdateParams}
      />,
    );
    const projectBtn = await screen.findByTitle("Go to project");
    mockUpdateParams.mockClear();
    mockTo.mockClear();
    fireEvent.click(projectBtn);
    expect(mockUpdateParams).toHaveBeenCalledWith({ projectId: "project-1", edit: undefined });
    expect(mockTo).not.toHaveBeenCalled();
  });

  it("keeps Projects Center in a quiet loading state and retries automatically when listProjects times out", async () => {
    vi.useFakeTimers();
    try {
      const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
      mockGetProject.mockImplementation(async (id: string) => projectDetail(id, []));
      mockListSessions.mockResolvedValue({ sessions: [] });
      mockListProjects
        .mockRejectedValueOnce(new BackendTimeoutError("projects.list_projects", 3000))
        .mockResolvedValueOnce({
          projects: [
            { id: "p-delayed", name: "Delayed Project", status: "active", session_count: 0, created_at: 1, updated_at: 1 },
          ],
        });

      const { container, unmount } = render(
        <Surface
          contract={
            {
              actions: { updateParams: mockUpdateParams },
              bus: { subscribe: vi.fn(() => vi.fn()) },
              capabilities: {
                layout: { available: true },
                project: { available: false },
                session: { available: false },
              },
              params: {},
            } as any
          }
          extension={{ id: "lens.projects" } as any}
          pane={{ id: "home-pane", params: {} } as any}
          updateParams={mockUpdateParams}
        />,
      );

      await act(async () => {
        await Promise.resolve();
      });

      // Quiet loading state: no error banner, no /__lens/projects 404.
      expect(container.querySelector(".lens-projects-error")).toBeNull();
      expect(screen.getByText("Loading projects…")).toBeTruthy();

      // Automatic retry runs and renders the loaded project cleanly.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });

      expect(container.querySelector(".lens-projects-error")).toBeNull();
      expect(screen.queryByText("Loading projects…")).toBeNull();
      expect(screen.getByRole("button", { name: "Delayed Project" })).toBeTruthy();

      // Unmounting while a subsequent refresh timeout retry is armed cancels the timer.
      mockListProjects.mockRejectedValueOnce(new BackendTimeoutError("projects.list_projects", 3000));
      const callsBefore = mockListProjects.mock.calls.length;
      await act(async () => {
        window.dispatchEvent(new CustomEvent("lens:projects-refresh"));
        await Promise.resolve();
      });
      expect(mockListProjects).toHaveBeenCalledTimes(callsBefore + 1);
      unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(mockListProjects).toHaveBeenCalledTimes(callsBefore + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces a real Projects Center error without silent retry when the bridge truly fails", async () => {
    vi.useFakeTimers();
    try {
      const Surface = ProjectsDashboardSurface as React.ComponentType<any>;
      mockListSessions.mockResolvedValue({ sessions: [] });
      mockListProjects.mockRejectedValueOnce(new Error("Python bridge stopped"));

      const { container } = render(
        <Surface
          contract={
            {
              actions: { updateParams: mockUpdateParams },
              bus: { subscribe: vi.fn(() => vi.fn()) },
              capabilities: {
                layout: { available: true },
                project: { available: false },
                session: { available: false },
              },
              params: {},
            } as any
          }
          extension={{ id: "lens.projects" } as any}
          pane={{ id: "home-pane", params: {} } as any}
          updateParams={mockUpdateParams}
        />,
      );

      await act(async () => {
        await Promise.resolve();
      });

      const banner = container.querySelector(".lens-projects-error");
      expect(banner?.textContent).toBe("Python bridge stopped");
      expect(screen.queryByText("Loading projects…")).toBeNull();

      const callsAfterFailure = mockListProjects.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(mockListProjects).toHaveBeenCalledTimes(callsAfterFailure);
    } finally {
      vi.useRealTimers();
    }
  });
});
