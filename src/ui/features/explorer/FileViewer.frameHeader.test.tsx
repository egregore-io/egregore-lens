// @vitest-environment jsdom
// The file viewer in the surface frame (surface header v2, screens 2 and 5):
// path crumb and file name as identity, the saved state, Find and the
// Read | Edit switch as the file's own items, drawn by the frame in its row.
// Outside a frame the viewer keeps its own mode bar.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { getCM } from "@replit/codemirror-vim";
import type { WorkspaceFileReadResult } from "@/lib/types";
import type { FileEditBinding } from "@/stores/workbench/explorer";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { resetSurfaceHeadersForTest } from "@/ui/workbench/frame/surfaceHeader";
import { FileViewer } from "./FileViewer";

// The PDF viewer pulls a worker by `?url`, which this test runner refuses; this
// file never shows a PDF.
vi.mock("./PdfFileViewer", () => ({ PdfFileViewer: () => null }));

const file = {
  binary: false,
  contents: "# Surface and layout architecture\n",
  lines: 1,
  path: "/repo/internal/research/2026-11-25-surface-architecture-review.md",
  size_bytes: 34,
  tokens: 8,
} as WorkspaceFileReadResult;

const props = {
  openPaths: [file.path],
  activePath: file.path,
  loading: false,
  error: null,
  treeOpen: false,
  onToggleTree: vi.fn(),
  onSelectFile: vi.fn(),
  onCloseFile: vi.fn(),
  canEditFile: true,
  fileEditWriter: "workspace" as const,
  fileVisit: 1,
  fileEditOwner: "owner-1",
  file,
  onOpenFileEdit: vi.fn(async (target: WorkspaceFileReadResult): Promise<FileEditBinding> => ({
    writer: "workspace",
    path: target.path,
    grantId: `grant:${target.path}`,
    baseContents: target.contents,
  })),
  onSaveFile: vi.fn(async () => file),
};

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
});

afterEach(() => {
  cleanup();
  resetSurfaceHeadersForTest();
  window.localStorage.removeItem("lens.experimental.v1");
});

function framed() {
  return render(
    <SurfaceFrame frameKey="files-1" placement="rail" title="Files" policy={() => ({ placement: "rail", title: "Files", handlers: {} })}>
      <FileViewer {...props} />
    </SurfaceFrame>,
  );
}

describe("FileViewer in the frame", () => {
  it("declares crumb, name, Find and Read | Edit to the frame row", async () => {
    framed();
    const row = document.querySelector<HTMLElement>("[data-surface-frame-row]")!;
    await waitFor(() => expect(within(row).getByText("2026-11-25-surface-architecture-review.md")).toBeTruthy());
    expect(within(row).getByText("repo / internal / research")).toBeTruthy();
    const mode = within(row).getByRole("group", { name: "File mode" });
    expect(within(mode).getByRole("button", { name: "Read" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(row).getByRole("button", { name: /^Find/ })).toBeTruthy();
  });

  it("Edit from the row opens the file for editing; the saved state shows", async () => {
    framed();
    const row = document.querySelector<HTMLElement>("[data-surface-frame-row]")!;
    const mode = await within(row).findByRole("group", { name: "File mode" });
    fireEvent.click(within(mode).getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(props.onOpenFileEdit).toHaveBeenCalled());
    await waitFor(() => expect(within(row).getByRole("button", { name: "Edit" }).getAttribute("aria-pressed")).toBe("true"));
    expect(row.querySelector('[data-frame-item="saved"]')?.textContent).toMatch(/saved/);
  });

  it.each([false, true])("Find opens and focuses editor search with Vim enabled=%s", async (vim) => {
    window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorVim: vim }));
    const { container } = framed();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await waitFor(() => {
      const editor = container.querySelector<HTMLElement>(".cm-editor");
      expect(editor).toBeTruthy();
      if (vim) expect(getCM(EditorView.findFromDOM(editor!)!)).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    const search = container.querySelector<HTMLInputElement>(".cm-search input[main-field]");
    expect(search).toBeTruthy();
    expect(document.activeElement).toBe(search);
  });

  it("drops the viewer's own Read | Edit bar where the frame draws it", async () => {
    const { container } = framed();
    await waitFor(() => expect(container.querySelector(".file-viewer")?.getAttribute("data-frame-owns-mode")).toBe("true"));
  });

  it("outside a frame keeps its own mode bar", () => {
    const { container } = render(<FileViewer {...props} />);
    expect(container.querySelector(".file-viewer")?.getAttribute("data-frame-owns-mode")).toBeNull();
    expect(screen.getByRole("group", { name: "File mode" })).toBeTruthy();
  });
});
