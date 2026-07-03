// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryCompositionBus } from "@/ui/workbench/contracts";

const {
  mockGetProject,
  mockListActionItems,
  mockProjectGitChanges,
} = vi.hoisted(() => ({
  mockGetProject: vi.fn(),
  mockListActionItems: vi.fn(),
  mockProjectGitChanges: vi.fn(),
}));

vi.mock("@/ui/design/primitives", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement("button", props, children),
}));

vi.mock("@/ui/extensions/host", () => ({
  addProjectPlanComment: vi.fn(),
  createExtensionStorage: () => ({
    readText: () => "repo-1",
    writeText: vi.fn(),
    subscribe: () => () => {},
  }),
  getProject: mockGetProject,
  getProjectPlanComments: vi.fn(async () => ({ comments: [], open_count: 0 })),
  listActionItems: mockListActionItems,
  projectGitChanges: mockProjectGitChanges,
  updateActionItem: vi.fn(),
}));

import { ProjectCodingPanelsSurface } from "./ProjectCodingPanelsSurface";

function codingContract() {
  return {
    identity: { surfaceId: `panels-${Math.random()}`, kind: "extension" },
    params: { projectId: "p1", sessionId: "s1" },
    capabilities: {
      project: { available: true, projectId: "p1" },
      session: { available: true, sessionId: "s1" },
      scaffold: {
        available: true,
        associations: [],
        getScaffold: () => null,
        invokeScaffold: vi.fn(),
      },
      workspace: { available: false },
    },
    bus: sharedBus,
  };
}

const sharedBus = createMemoryCompositionBus("coding-panels-test");

describe("ProjectCodingPanelsSurface", () => {
  beforeEach(() => {
    mockGetProject.mockReset();
    mockListActionItems.mockReset();
    mockProjectGitChanges.mockReset();
    mockGetProject.mockResolvedValue({
      id: "p1",
      name: "Project",
      resources: [
        {
          id: "repo-1",
          kind: "folder",
          label: "Repo",
          path: "/repo",
          project_id: "p1",
          role: "primary",
          trust_level: "trusted",
        },
      ],
    });
    mockListActionItems.mockResolvedValue({ items: [] });
    mockProjectGitChanges.mockResolvedValue({
      base_ref: "HEAD",
      branch: "main",
      changes: [],
      diff: null,
      diff_truncated: false,
      error: null,
      repo_path: "/repo",
      selected_path: null,
      updated_at: 1,
    });
  });

  it("does not restart git inspection when the workbench provides an equivalent new contract object", async () => {
    const { rerender } = render(
      <ProjectCodingPanelsSurface
        chat={null}
        contract={codingContract() as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
        surface={{ id: "project-coding-panels" } as any}
        updateParams={vi.fn()}
      />,
    );

    await screen.findByText("0 files · main");
    expect(mockProjectGitChanges).toHaveBeenCalledTimes(1);

    rerender(
      <ProjectCodingPanelsSurface
        chat={null}
        contract={codingContract() as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
        surface={{ id: "project-coding-panels" } as any}
        updateParams={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText("0 files · main")).toBeTruthy());
    expect(mockProjectGitChanges).toHaveBeenCalledTimes(1);
  });
});
