// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockFocusSession,
  mockInvokeScaffold,
  mockOpenSurface,
  mockSurfaceUserActionError,
} = vi.hoisted(() => ({
  mockFocusSession: vi.fn(),
  mockInvokeScaffold: vi.fn(),
  mockOpenSurface: vi.fn(),
  mockSurfaceUserActionError: vi.fn(),
}));

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: mockSurfaceUserActionError,
}));

vi.mock("@/ui/design/primitives", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement("button", props, children),
}));

vi.mock("@/ui/extensions/host", () => ({
  CodeMirrorViewer: ({ value }: { value?: string }) =>
    React.createElement("textarea", {
      "aria-label": "Editor",
      readOnly: true,
      value: value ?? "",
    }),
  createExtensionStorage: () => ({
    readText: () => "repo-1",
    writeText: vi.fn(),
    subscribe: () => () => {},
  }),
  getProject: vi.fn(async () => ({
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
  })),
  listProjectDocs: vi.fn(async () => ({ docs: [] })),
  readProjectDoc: vi.fn(async () => null),
  readWorkspaceFile: vi.fn(async () => ({
    binary: false,
    contents: "",
    lines: 0,
    path: "/repo/src/app.ts",
    size_bytes: 0,
    tokens: 0,
    truncated: false,
  })),
  writeProjectDoc: vi.fn(async () => null),
  useOpenExtensionSurface: () => vi.fn(),
}));

import { ProjectCodingSurface } from "./ProjectCodingSurface";

function codingContract() {
  return {
    identity: { surfaceId: "coding", kind: "extension" },
    params: { projectId: "p1", sessionId: "s1" },
    capabilities: {
      project: { available: true, projectId: "p1" },
      session: {
        available: true,
        activeSessionMeta: null,
        focusSession: mockFocusSession,
        sessionId: "s1",
      },
      scaffold: {
        available: true,
        associations: [],
        getScaffold: (name: string) =>
          name === "file_manager"
            ? {
                id: "file-manager",
                type: "file_manager",
                coord: "",
                summary: "",
                status: "ready",
                state: {
                  files: {
                    "/repo/src/app.ts": {
                      path: "/repo/src/app.ts",
                      content: "console.log('hi')",
                      attrs: { path: "/repo/src/app.ts" },
                    },
                  },
                },
              }
            : null,
        invokeScaffold: mockInvokeScaffold,
      },
      workspace: { available: false },
      layout: { available: true, openSurface: mockOpenSurface },
    },
    bus: { publish: vi.fn(), subscribe: vi.fn(() => vi.fn()) },
  };
}

describe("ProjectCodingSurface", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    mockFocusSession.mockReset();
    mockInvokeScaffold.mockReset();
    mockOpenSurface.mockReset();
    mockSurfaceUserActionError.mockReset();
    mockInvokeScaffold.mockImplementation(({ operation }) =>
      operation === "close"
        ? Promise.reject(new Error("backend close failed"))
        : Promise.resolve(null),
    );
  });

  it("surfaces file_manager close failures instead of swallowing them", async () => {
    render(
      <ProjectCodingSurface
        chat={null}
        contract={codingContract() as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
        surface={{ id: "project-coding" } as any}
        updateParams={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Close app.ts" }));

    await waitFor(() =>
      expect(mockInvokeScaffold).toHaveBeenCalledWith({
        scaffoldType: "file_manager",
        operation: "close",
        params: { path: "/repo/src/app.ts" },
      }),
    );
    await waitFor(() =>
      expect(mockSurfaceUserActionError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({
          action: "close-file-tab",
          area: "coding-mode",
          details: { path: "/repo/src/app.ts" },
          message: "Could not close file tab.",
        }),
      ),
    );
  });

  it("offers an actionable Project Wiki path when no editable plan exists", async () => {
    render(
      <ProjectCodingSurface
        chat={null}
        contract={codingContract() as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
        surface={{ id: "project-coding" } as any}
        updateParams={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Open Project Wiki" }));

    expect(mockOpenSurface).toHaveBeenCalledWith(
      expect.objectContaining({
        extensionSurfaceId: "project-wiki",
        params: { projectId: "p1", kind: "plans" },
        regionAffinity: "right",
        title: "Project Wiki",
      }),
    );
  });

  it("does not refocus the same session when the workbench provides an equivalent new contract object", async () => {
    const { rerender } = render(
      <ProjectCodingSurface
        chat={null}
        contract={codingContract() as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
        surface={{ id: "project-coding" } as any}
        updateParams={vi.fn()}
      />,
    );

    await waitFor(() => expect(mockFocusSession).toHaveBeenCalledWith("s1"));
    expect(mockFocusSession).toHaveBeenCalledTimes(1);

    rerender(
      <ProjectCodingSurface
        chat={null}
        contract={codingContract() as any}
        extension={{ id: "lens.projects" } as any}
        pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
        surface={{ id: "project-coding" } as any}
        updateParams={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText("No editable plan yet")).toBeTruthy());
    expect(mockFocusSession).toHaveBeenCalledTimes(1);
  });
});
