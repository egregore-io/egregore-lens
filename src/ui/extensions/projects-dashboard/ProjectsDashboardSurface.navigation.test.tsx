// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { describe, expect, it, vi } from "vitest";

const { mockTo, mockUpdateParams } = vi.hoisted(() => ({
  mockTo: vi.fn(),
  mockUpdateParams: vi.fn(),
}));

vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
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
    rail: [],
    surfaces: [],
    toasts: [],
    views: [],
    dispose: async () => {},
  };
  return {
    PROJECT_CODING_WORKBENCH_VIEW_ID: "coding",
    createExtensionStorage: () => ({
      readJson: () => null,
      writeJson: vi.fn(),
    }),
    ensureProjectConciergeSession: vi.fn(async () => null),
    enterProjectCodingMode: vi.fn(async () => null),
    getProject: vi.fn(async () => null),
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
    listProjects: vi.fn(async () => ({ projects: [] })),
    openProjectWorkspaceFolder: vi.fn(async () => null),
    pickFolderPath: vi.fn(async () => null),
    projectGitChanges: vi.fn(async () => ({ clean: true, files: [] })),
    projectStatusDigest: vi.fn(async () => null),
    readProjectDashboardLayout: vi.fn(async () => ({ content: null, path: "" })),
    requestFleetChatWindow: vi.fn(async () => null),
    updateProject: vi.fn(async () => null),
    useOpenExtensionSurface: () => vi.fn(),
    useOpenWorkbenchChat: () => vi.fn(),
    writeProjectDashboardLayout: vi.fn(async () => null),
  };
});

import { ProjectsDashboardSurface } from "./ProjectsDashboardSurface";

describe("ProjectsDashboardSurface navigation", () => {
  it("opens project tiles through canonical navigation instead of local param mutation", async () => {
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

    fireEvent.click(await screen.findByTestId("project-tile"));

    await waitFor(() =>
      expect(mockTo).toHaveBeenCalledWith({
        kind: "extension-surface",
        extensionId: "lens.projects",
        extensionSurfaceId: "projects-dashboard",
        params: { projectId: "project-1" },
      }),
    );
    expect(mockUpdateParams).not.toHaveBeenCalledWith({ projectId: "project-1" });
  });
});
