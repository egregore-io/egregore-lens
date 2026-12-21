// @vitest-environment jsdom
// The file viewer in the surface frame (surface header revision 2, screens 2 and 5):
// The frame supplies identity and Find; the file pane keeps the labeled
// Read | Edit switch so it remains usable in the desktop right rail.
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
  it("declares identity and Find to the frame, with one labeled switch in the pane", async () => {
    framed();
    const row = document.querySelector<HTMLElement>("[data-surface-frame-row]")!;
    await waitFor(() => expect(within(row).getByText("2026-11-25-surface-architecture-review.md")).toBeTruthy());
    expect(within(row).getByText("repo / internal / research")).toBeTruthy();
    expect(within(row).queryByRole("group", { name: "File mode" })).toBeNull();
    const mode = screen.getByRole("group", { name: "File mode" });
    expect(within(mode).getByRole("button", { name: "Read mode" }).getAttribute("aria-pressed")).toBe("true");
    expect(within(mode).getByRole("button", { name: "Edit file" }).textContent).toBe("Edit");
    expect(within(row).getByRole("button", { name: /^Find/ })).toBeTruthy();
  });

  it("Edit opens and focuses the existing text editor; the saved state shows in the frame", async () => {
    framed();
    const row = document.querySelector<HTMLElement>("[data-surface-frame-row]")!;
    const edit = screen.getByRole("button", { name: "Edit file" });
    edit.focus();
    fireEvent.click(edit);
    await waitFor(() => expect(props.onOpenFileEdit).toHaveBeenCalled());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText(`Edit ${file.path}`)));
    expect(edit.getAttribute("aria-pressed")).toBe("true");
    expect(row.querySelector('[data-frame-item="saved"]')?.textContent).toMatch(/saved/);
  });

  it("does not steal focus if the user leaves the Edit button before the editor opens", async () => {
    framed();
    const edit = screen.getByRole("button", { name: "Edit file" });
    const read = screen.getByRole("button", { name: "Read mode" });
    edit.focus();
    fireEvent.click(edit);
    read.focus();
    await screen.findByLabelText(`Edit ${file.path}`);
    expect(document.activeElement).toBe(read);
  });

  it.each([false, true])("Find opens and focuses editor search with Vim enabled=%s", async (vim) => {
    window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorVim: vim }));
    const { container } = framed();
    fireEvent.click(await screen.findByRole("button", { name: "Edit file" }));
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

  it("outside a frame keeps its own mode bar", () => {
    render(<FileViewer {...props} />);
    expect(screen.getByRole("group", { name: "File mode" })).toBeTruthy();
  });
});
