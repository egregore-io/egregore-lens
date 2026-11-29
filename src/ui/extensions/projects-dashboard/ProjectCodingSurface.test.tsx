// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { EditorView } from "@codemirror/view";
import { Vim, getCM } from "@replit/codemirror-vim";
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

vi.mock("@/ui/design/primitives", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/design/primitives")>()),
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    React.createElement("button", props, children),
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  CodeMirrorViewer: (await importOriginal<typeof import("@/ui/extensions/host")>()).CodeMirrorViewer,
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

import { readProjectDoc } from "@/ui/extensions/host";
import { ProjectCodingSurface } from "./ProjectCodingSurface";

function codingContract(initialContent = "console.log('hi')") {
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
                      content: initialContent,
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

// T-517 (Bravo's hold of c21db3c3): a 552,029-byte plan saved as its 500,089-byte transport preview.
const PLAN_TAIL = "END-OF-PLAN-T517\n";
function largePlan(): string {
  const head = "# Work plan\n";
  const body = "notes for the next step\n".repeat(23_100).slice(0, 552_029 - head.length - PLAN_TAIL.length);
  return head + body + PLAN_TAIL;
}

async function savePlanEdit(content: string) {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  mockListProjectDocs.mockResolvedValueOnce({ docs: [{ slug: "work", title: "Work plan" }] });
  vi.mocked(readProjectDoc).mockResolvedValue({
    project_id: "p1", slug: "work", kind: "plans", title: "Work plan", path: "/repo/plans/work.md",
    updated_at: 1, content, body: content,
  } as Awaited<ReturnType<typeof readProjectDoc>>);
  const { container } = render(<ProjectCodingSurface chat={null} contract={codingContract() as any}
    extension={{ id: "lens.projects" } as any} pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
    surface={{ id: "project-coding" } as any} updateParams={vi.fn()} />);
  const view = await waitFor(() => {
    const el = container.querySelector<HTMLElement>(".cm-editor");
    expect(el).not.toBeNull();
    return EditorView.findFromDOM(el!)!;
  });
  act(() => view.dispatch({ changes: { from: 0, insert: "plain edit\n" }, userEvent: "input.type" }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save" })); });
  return {
    container,
    writes: mockInvokeScaffold.mock.calls
      .filter(([call]) => call.operation === "write")
      .map(([call]) => call.params.content as string),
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

  it("saves a 552 KB Coding Mode plan keeping every byte", async () => {
    const original = largePlan();
    expect(new TextEncoder().encode(original).length).toBe(552_029);
    try {
      const { writes } = await savePlanEdit(original);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toBe("plain edit\n" + original);
      expect(writes[0].endsWith(PLAN_TAIL)).toBe(true);
    } finally {
      vi.mocked(readProjectDoc).mockResolvedValue(null as never);
    }
  });

  it("never writes back a shortened Coding Mode plan, through either writer", async () => {
    const original = largePlan();
    const preview = original.slice(0, 500_000)
      + "\n...[truncated " + (original.length - 500_000).toLocaleString("en-US")
      + " chars for Electron UI transport; backend data unchanged]";
    try {
      const { container, writes } = await savePlanEdit(preview);
      expect(writes).toEqual([]);
      const { writeProjectDoc } = await import("@/ui/extensions/host");
      expect(vi.mocked(writeProjectDoc)).not.toHaveBeenCalled();
      expect(container.textContent).toMatch(/shortened preview, not the whole file/);
    } finally {
      vi.mocked(readProjectDoc).mockResolvedValue(null as never);
    }
  });

  it("keeps a Vim mark through a Coding Mode file save", async () => {
    window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorVim: true }));
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    const original = "first\nsecond";
    let contents = original;
    let finish!: () => void;
    const write = new Promise<void>((resolve) => { finish = resolve; });
    mockInvokeScaffold.mockImplementation(async ({ operation, params }) => {
      if (operation === "write") { await write; contents = params.content; }
    });
    const base = codingContract(original);
    const contract = {
      ...base,
      capabilities: {
        ...base.capabilities,
        workspace: {
          available: true,
          readFile: async (path: string) => ({ path, contents, binary: false, truncated: false, lines: 2, size_bytes: contents.length, tokens: 2 }),
        },
      },
    };
    try {
      const { container } = render(<ProjectCodingSurface chat={null} contract={contract as any}
        extension={{ id: "lens.projects" } as any} pane={{ params: { projectId: "p1", sessionId: "s1" } } as any}
        surface={{ id: "project-coding" } as any} updateParams={vi.fn()} />);
      fireEvent.click(await screen.findByText("app.ts"));
      const view = await waitFor(() => {
        const el = container.querySelector<HTMLElement>(".cm-editor");
        const view = el && EditorView.findFromDOM(el);
        expect(view && getCM(view)).toBeTruthy();
        return view!;
      });
      act(() => {
        view.dispatch({ changes: { from: view.state.doc.length, insert: "!" }, userEvent: "input.type" });
        const cm = getCM(view)!;
        cm.setCursor(0, 0);
        Vim.handleKey(cm as never, "m", "user");
        Vim.handleKey(cm as never, "a", "user");
        cm.setCursor(1, 0);
        Vim.handleEx(cm as never, "w");
      });
      await screen.findByText("Saving through file_manager...");
      const pendingText = view.state.doc.toString();
      act(() => view.dispatch({ changes: { from: 0, insert: "late" }, userEvent: "input.paste" }));
      expect(view.state.doc.toString()).toBe(pendingText);
      await act(async () => { finish(); });
      await screen.findByText("Saved.");
      act(() => {
        getCM(view)!.setCursor(1, 0);
        Vim.handleKey(getCM(view)! as never, "'", "user");
        Vim.handleKey(getCM(view)! as never, "a", "user");
      });
      expect(getCM(view)!.getCursor().line).toBe(0);
    } finally {
      finish();
      window.localStorage.removeItem("lens.experimental.v1");
      Vim.resetVimGlobalState_();
    }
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
    const editorView = () => EditorView.findFromDOM(screen.getByRole("textbox"))!;
    const view = editorView();
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "two unsaved" }, userEvent: "input.type" }));
    const target = focus === "inactive file"
      ? screen.getByText("three.ts").closest("button")!
      : screen.getByRole("button", { name: focus === "fixed plan" ? "Work plan" : "Save" });
    target.focus();
    expect(document.activeElement).toBe(target);
    fireEvent.keyDown(target, { key: "w", ctrlKey: true });

    if (focus === "fixed plan") {
      expect(mockInvokeScaffold).not.toHaveBeenCalled();
      expect(editorView().state.doc.toString()).toBe("two unsaved");
      return;
    }
    const closed = focus === "inactive file" ? "three.ts" : "two.ts";
    expect(mockInvokeScaffold).toHaveBeenCalledOnce();
    expect(mockInvokeScaffold).toHaveBeenCalledWith({
      scaffoldType: "file_manager", operation: "close", params: { path: `/repo/src/${closed}` },
    });
    expect(screen.queryByRole("button", { name: `Close ${closed}` })).toBeNull();
    expect(editorView().state.doc.toString()).toBe(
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
