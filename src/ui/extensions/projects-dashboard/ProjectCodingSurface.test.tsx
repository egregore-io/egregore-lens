// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockFocusSession,
  mockListProjectDocs,
  mockInvokeScaffold,
  mockOpenSurface,
  mockSurfaceUserActionError,
} = vi.hoisted(() => ({
  mockFocusSession: vi.fn(),
  mockListProjectDocs: vi.fn(),
  mockInvokeScaffold: vi.fn(),
  mockOpenSurface: vi.fn(),
  mockSurfaceUserActionError: vi.fn(),
}));

vi.mock("@/ui/design/primitives", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement("button", props, children),
}));

vi.mock("@/ui/extensions/host", () => ({
  CodeMirrorViewer: ({ contents, onChange }: { contents: string; onChange: (draft: string) => void }) =>
    React.createElement("textarea", {
      "aria-label": "Editor",
      value: contents,
      onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => onChange(event.target.value),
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
  listProjectDocs: mockListProjectDocs,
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
  surfaceUserActionError: mockSurfaceUserActionError,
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
    mockListProjectDocs.mockReset().mockResolvedValue({ docs: [] });
    mockInvokeScaffold.mockReset();
    mockOpenSurface.mockReset();
    mockSurfaceUserActionError.mockReset();
    mockInvokeScaffold.mockImplementation(({ operation }) =>
      operation === "close"
        ? Promise.reject(new Error("backend close failed"))
        : Promise.resolve(null),
    );
  });

  it.each(["inactive file", "strip control", "fixed plan"])("respects file close policy from the %s", async (focus) => {
    mockListProjectDocs.mockResolvedValue({ docs: [{ slug: "work", title: "Work plan" }] });
    const contract = codingContract();
    const scaffold = contract.capabilities.scaffold.getScaffold("file_manager")!;
    const files = scaffold.state.files;
    for (const suffix of ["two", "three"]) {
      const path = `/repo/src/${suffix}.ts`;
      Object.assign(files, { [path]: { path, content: suffix, attrs: { path } } });
    }
    contract.capabilities.scaffold.getScaffold = name => name === "file_manager" ? scaffold : null;
    mockInvokeScaffold.mockResolvedValue(null);
    render(<ProjectCodingSurface chat={null} contract={contract as any}
      extension={{ id: "lens.projects" } as any}
      pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
      surface={{ id: "project-coding" } as any} updateParams={vi.fn()} />);
    fireEvent.click(await screen.findByText("two.ts"));
    const editor = screen.getByRole("textbox", { name: "Editor" });
    fireEvent.change(editor, { target: { value: "two unsaved" } });
    const target = focus === "inactive file"
      ? screen.getByText("three.ts").closest("button")!
      : screen.getByRole("button", { name: focus === "fixed plan" ? "Work plan" : "Save" });
    target.focus();
    expect(document.activeElement).toBe(target);
    fireEvent.keyDown(target, { key: "w", ctrlKey: true });

    if (focus === "fixed plan") {
      expect(mockInvokeScaffold).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox", { name: "Editor" })).toHaveProperty("value", "two unsaved");
      return;
    }
    const closed = focus === "inactive file" ? "three.ts" : "two.ts";
    expect(mockInvokeScaffold).toHaveBeenCalledOnce();
    expect(mockInvokeScaffold).toHaveBeenCalledWith({
      scaffoldType: "file_manager", operation: "close", params: { path: `/repo/src/${closed}` },
    });
    expect(screen.queryByRole("button", { name: `Close ${closed}` })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Editor" })).toHaveProperty("value",
      focus === "inactive file" ? "two unsaved" : "console.log('hi')");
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

  it("offers an actionable Documents path when no editable plan exists", async () => {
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

    fireEvent.click(await screen.findByRole("button", { name: "Open Documents" }));

    expect(mockOpenSurface).toHaveBeenCalledWith(
      expect.objectContaining({
        extensionSurfaceId: "project-wiki",
        params: { projectId: "p1", kind: "plans" },
        regionAffinity: "right",
        title: "Documents",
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
