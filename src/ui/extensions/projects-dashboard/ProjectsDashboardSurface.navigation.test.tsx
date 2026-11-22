// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockGetProject,
  mockListProjects,
  mockOpenSurface,
  mockTo,
  mockUpdateParams,
  storageState,
  projectIntegrations,
  mockActionSourceRefresh,
  extensionRegistry,
  mockAddScopedRuntimeLink,
  mockRemoveScopedRuntimeLink,
  runtimeStub,
  decisionsReader,
  mockLinkFolder,
  mockAddResource,
} = vi.hoisted(() => ({
  mockGetProject: vi.fn(),
  mockListProjects: vi.fn(),
  mockOpenSurface: vi.fn(),
  mockTo: vi.fn(),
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
  runtimeStub: { current: null as unknown },
  decisionsReader: { current: null as unknown },
  mockLinkFolder: vi.fn(),
  mockAddResource: vi.fn(),
}));

vi.mock("@/runtime", () => ({
  useLensRuntime: () => {
    runtimeStub.current ??= {
      projects: {
        addResource: mockAddResource,
        removeResource: vi.fn(),
        linkFolder: mockLinkFolder,
        addScopedRuntimeLink: mockAddScopedRuntimeLink,
        removeScopedRuntimeLink: mockRemoveScopedRuntimeLink,
      },
      windows: { pickFolderPath: vi.fn(async () => undefined) },
    };
    return runtimeStub.current;
  },
  // The Action Board card view's detail reads through its store, which takes
  // the runtime when there is one.
  useLensRuntimeOptional: () => null,
}));

vi.mock("@/ui/design/primitives", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement("button", props, children),
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) =>
    React.createElement("textarea", props),
  Input: React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>((props, ref) =>
    React.createElement("input", { ...props, ref }),
  ),
  Disclosure: ({ label, children }: { label: React.ReactNode; children: React.ReactNode }) =>
    React.createElement("details", null, React.createElement("summary", null, label), children),
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipProvider: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@/ui/extensions/host", async () => {
  const React = await import("react");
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
    PROJECT_CODING_WORKBENCH_VIEW_ID: "coding",
    createExtensionStorage: () => ({
      readJson: (_key: string, fallback: unknown) =>
        storageState.has(_key) ? storageState.get(_key) : fallback,
      writeJson: (_key: string, value: unknown) => {
        storageState.set(_key, value);
      },
      // The Action Board card view's detail reads its own keys.
      readText: () => null,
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
      record: vi.fn(),
      back: vi.fn(),
      forward: vi.fn(),
      reconcile: vi.fn(),
      canGoBack: false,
      canGoForward: false,
      marketplaceNav: { activePage: null, canGoBack: false, canGoForward: false },
    }),
    useOpenExtensionSurface: () => vi.fn(),
    useOpenDecisionsReader: () => decisionsReader.current,
    surfaceUserActionError: vi.fn(),
    writeProjectDashboardLayout: vi.fn(async () => null),
  };
});

import { pickFolderPath, projectGitChanges, readProjectDashboardLayout } from "@/ui/extensions/host";
import { ProjectsDashboardSurface } from "./ProjectsDashboardSurface";

describe("ProjectsDashboardSurface navigation", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    mockGetProject.mockReset();
    mockGetProject.mockResolvedValue(null);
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
    projectIntegrations.splice(0);
    decisionsReader.current = null;
    mockLinkFolder.mockReset();
    mockAddResource.mockReset();
  });

  it("shows Overview/Metrics and keeps only one project bento expanded", async () => {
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
      ["nexus", "Agents and threads", "lens.project-nexus", "lens.nexus"],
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
    const metricsTab = screen.getByRole("tab", { name: "Metrics" });
    expect(overviewTab.getAttribute("tabindex")).toBe("0");
    expect(metricsTab.getAttribute("tabindex")).toBe("-1");
    fireEvent.keyDown(overviewTab, { key: "ArrowRight" });
    expect(metricsTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(metricsTab);
    fireEvent.click(overviewTab);
    const action = screen.getByRole("button", { name: "Expand Action Board" });
    const nexus = screen.getByRole("button", { name: "Expand Agents and threads" });
    fireEvent.click(action);
    expect(action.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(nexus);
    expect(action.getAttribute("aria-expanded")).toBe("false");
    expect(nexus.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("tab", { name: "Metrics" }));
    expect(screen.getByText("Tokens · 24h")).toBeTruthy();
    expect(screen.getByText("Tool calls")).toBeTruthy();
    expect(screen.getByText("Context budget")).toBeTruthy();
    const metrics = screen.getByLabelText("Project metrics");
    expect(metrics.textContent).toContain("24-hour token usage unavailable");
    expect(metrics.textContent).not.toContain("999");
    expect(screen.queryByText("action-board:summary")).toBeNull();
  });

  it("adds Decisions as the third project tab, with the open count on the tab and the panel only there", async () => {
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
      "overview",
      "metrics",
      "decisions",
      "action-board",
    ]);
    // The count is read while the tab is not selected, through the same owner.
    const decisionsTab = screen.getByRole("tab", { name: "Decisions, 3 open" });
    expect(decisionsTab.textContent).toBe("Decisions3");
    expect(owners).toHaveLength(1);
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
    const metricsTab = screen.getByRole("tab", { name: "Metrics" });
    fireEvent.click(metricsTab);
    fireEvent.keyDown(metricsTab, { key: "ArrowRight" });
    expect(decisionsTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(decisionsTab);
    const panel = screen.getByRole("tabpanel");
    expect(panel.getAttribute("aria-labelledby")).toBe("project-dashboard-tab-decisions");
    expect(screen.getByRole("region", { name: "Needs you" })).toBeTruthy();
    expect(screen.getByRole("article", { name: "D-3 Ship the rail fix?" })).toBeTruthy();
    expect(screen.queryByText("NOW")).toBeNull();
    expect(owners).toHaveLength(1);
    fireEvent.keyDown(decisionsTab, { key: "Home" });
    expect(screen.getByRole("tab", { name: "Overview" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("tab", { name: "Overview" }), { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: "Action Board" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(screen.getByRole("tab", { name: "Action Board" }), { key: "ArrowLeft" });
    expect(decisionsTab.getAttribute("aria-selected")).toBe("true");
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
  });

  it("expands a card of the Overview's Action Board panel in place; Go to Action Board then opens that task in the tab", async () => {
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
    fireEvent.click(await screen.findByRole("button", { name: "Open Ship it" }));
    // In place: the Overview stays, the tab is not shown, nothing navigates.
    expect(overviewTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByTestId("board-view")).toBeNull();
    expect(screen.getByRole("region", { name: "Task detail" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close Ship it" }).getAttribute("aria-expanded")).toBe("true");
    expect(open).not.toHaveBeenCalled();
    expect(mockTo).not.toHaveBeenCalled();
    // Go to Action Board opens the same task in the tab.
    fireEvent.click(screen.getByRole("button", { name: "Go to Action Board" }));
    expect(screen.getByRole("tab", { name: "Action Board" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("board-view").textContent).toBe("board:project-1:Egregore:a2");
    expect(mockTo).not.toHaveBeenCalled();
    // Back on the Overview the panel still shows its open task.
    fireEvent.click(screen.getByRole("tab", { name: "Overview" }));
    expect(await screen.findByRole("button", { name: "Close Ship it" })).toBeTruthy();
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

  it("lists linked repos in the REPOS panel and the header strip, and links through the host only", async () => {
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
    const repos = await screen.findByRole("article", { name: "Repos" });
    await waitFor(() => expect(within(repos).getByRole("heading", { name: "2 linked" })).toBeTruthy());
    const rows = within(repos).getAllByRole("listitem").map((row) => row.textContent ?? "");
    expect(rows).toEqual([expect.stringContaining("lens"), expect.stringContaining("notes")]);
    // One source of truth: the header strip shows the same rows with the same chip.
    const strip = document.querySelector(".lens-projects-repo-strip") as HTMLElement;
    expect(within(strip).getByRole("img", { name: "Repository" })).toBeTruthy();
    expect(strip.textContent).toContain("notes");
    expect(strip.textContent).not.toContain("nerve");

    const reads = mockGetProject.mock.calls.length;
    fireEvent.click(within(repos).getByRole("button", { name: "Link repo" }));
    const input = within(repos).getByRole("textbox", { name: "Folder path" });
    fireEvent.change(input, { target: { value: "/home/u/Projects/egregore" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(mockLinkFolder).toHaveBeenCalledWith("project-1", "/home/u/Projects/egregore"));
    await waitFor(() => expect(mockGetProject.mock.calls.length).toBeGreaterThan(reads));

    vi.mocked(pickFolderPath).mockResolvedValueOnce("/home/u/picked");
    fireEvent.click(screen.getByRole("button", { name: "+ attach folder" }));
    await waitFor(() => expect(mockLinkFolder).toHaveBeenCalledWith("project-1", "/home/u/picked"));
    // The host decides repo or folder: nothing here runs git or writes a resource directly.
    expect(projectGitChanges).not.toHaveBeenCalled();
    expect(mockAddResource).not.toHaveBeenCalled();
  });

  it("shows the nerve center as one compact row that copies its path instead of printing it", async () => {
    const root = "/home/u/.local/state/lens-projects-dev/projects/58838ccc278b435c9cb1a7142f505dad";
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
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
    const copy = await screen.findByRole("button", { name: "Copy nerve center path" });
    const row = copy.closest(".lens-projects-nerve") as HTMLElement;
    expect(row.textContent).toContain("Nerve center");
    expect(row.textContent).not.toContain(root);
    expect(row.textContent).not.toContain("shared by the fleet");
    expect(within(row).getByRole("button", { name: /Open folder/ })).toBeTruthy();
    // The explanation is kept for hover and assistive technology.
    expect(document.getElementById(copy.getAttribute("aria-describedby")!)?.textContent).toBe(
      "Shared by the fleet and every session's .internal",
    );
    await act(async () => {
      fireEvent.click(copy);
    });
    expect(writeText).toHaveBeenCalledWith(root);
  });

  it("renders the Concept B aggregate without the legacy widget host", async () => {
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

    expect(await screen.findByText("scope: all projects")).toBeTruthy();
    expect(screen.getByText("Needs attention")).toBeTruthy();
    expect(screen.getByText("Fleet")).toBeTruthy();
    expect(screen.getByText("Tokens · 24h")).toBeTruthy();
    expect(screen.getByText("Tool calls")).toBeTruthy();
    expect(screen.getByText("Context budget")).toBeTruthy();
    expect(screen.getByText("Across projects")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Full" })).toBeNull();
    // The all-projects view has no tab strip: no Decisions tab or panel there.
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();

    expect(screen.queryByTestId("project-tile")).toBeNull();
  });

  it("reads aggregate actions only through the official Action Board integration", async () => {
    const persistedAction = {
      id: "action-1",
      title: "Review canonical contract",
      description: "",
      status: "blocked",
      project: "Egregore",
      assignee: { type: "user", id: "" },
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

    expect(await screen.findByText("Review canonical contract")).toBeTruthy();
    expect(mockActionSourceRefresh).toHaveBeenCalledOnce();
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
      assignee: { type: "user", id: "" },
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
    expect(await screen.findByText("First blocker")).toBeTruthy();

    snapshot = [blockedAction("action-2", "Second blocker")];
    act(() => {
      for (const listener of listeners) listener();
    });

    expect(await screen.findByText("Second blocker")).toBeTruthy();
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
    expect(await screen.findByText("Nothing currently needs attention.")).toBeTruthy();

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
    expect(await screen.findByText("Current source blocker")).toBeTruthy();

    await act(async () => {
      releaseStale([blockedAction("stale", "Stale source blocker")]);
      await stale;
    });
    expect(screen.queryByText("Stale source blocker")).toBeNull();
    expect(screen.getByText("Current source blocker")).toBeTruthy();
  });

  it("updates mounted dependency bentos when the extension registry changes", async () => {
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
    expect(
      (
        await screen.findByRole("button", { name: "Expand Agents and threads" })
      ) as HTMLButtonElement,
    ).toHaveProperty("disabled", true);

    projectIntegrations.push({
      extension: { id: "lens.nexus" },
      integration: {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Agents and threads",
        goToLabel: "Open",
        Render: () => React.createElement("div", null, "Live Nexus integration"),
        open: () => ({ extensionId: "lens.nexus", surfaceId: "nexus", params: {} }),
      },
    });
    act(() => {
      extensionRegistry.revision += 1;
      for (const listener of extensionRegistry.listeners) listener();
    });

    expect(
      (
        await screen.findByRole("button", { name: "Expand Agents and threads" })
      ) as HTMLButtonElement,
    ).toHaveProperty("disabled", false);
    expect(screen.getByText("Live Nexus integration")).toBeTruthy();
  });

  it("reopens a remembered-closed Project Wiki from project detail", async () => {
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

    fireEvent.click(await screen.findByRole("button", { name: /project wiki/i }));

    await waitFor(() =>
      expect(mockOpenSurface).toHaveBeenCalledWith(
        expect.objectContaining({
          extensionId: "lens.projects",
          extensionSurfaceId: "project-wiki",
          params: { projectId: "project-1", kind: "plans" },
        }),
      ),
    );
    expect(storageState.get("project-wiki:closed:v1")).toEqual({});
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
      ["nexus", "Agents and threads", "lens.project-nexus", "lens.nexus"],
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
    storageState.clear();
    projectIntegrations.splice(0);
    seen.nexus.length = 0;
    seen["action-board"].length = 0;
    opens.nexus.mockReset();
    opens["action-board"].mockReset();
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
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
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
    const goTo = screen.getByRole("button", { name: "Open" }) as HTMLButtonElement;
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
      title: "  trisha\u0007 ",
    });
    render(surfaceFor("project-1"));
    await waitFor(() => expect(latest("nexus")?.runtimeLinks).toHaveLength(1));

    fireEvent.click(screen.getByRole("button", { name: "select nexus" }));
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(mockTo).toHaveBeenLastCalledWith({
      kind: "extension-surface",
      extensionId: "lens.nexus",
      extensionSurfaceId: "nexus-conversation",
      params: { projectId: "project-1" },
      title: "trisha",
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
      return surfaceFor(projectId);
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
});
