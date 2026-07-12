// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
}));

vi.mock("@/runtime", () => ({
  useLensRuntime: () => ({
    projects: {
      addResource: vi.fn(),
      removeResource: vi.fn(),
    },
  }),
}));

vi.mock("@/ui/design/primitives", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement("button", props, children),
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) =>
    React.createElement("textarea", props),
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
    writeProjectDashboardLayout: vi.fn(async () => null),
  };
});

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
      ["nexus", "Project threads", "lens.project-nexus", "lens.nexus"],
    ] as const) {
      projectIntegrations.push({
        extension: { id: pluginId },
        integration: {
          id,
          title,
          contract,
          version: 1,
          goToLabel: id === "nexus" ? "Go to thread" : "Go to Action Board",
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
    const nexus = screen.getByRole("button", { name: "Expand Project threads" });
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
        await screen.findByRole("button", { name: "Expand Project threads" })
      ) as HTMLButtonElement,
    ).toHaveProperty("disabled", true);

    projectIntegrations.push({
      extension: { id: "lens.nexus" },
      integration: {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Project threads",
        goToLabel: "Go to thread",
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
        await screen.findByRole("button", { name: "Expand Project threads" })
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
