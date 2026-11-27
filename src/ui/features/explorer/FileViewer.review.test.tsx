// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FileViewer } from "./FileViewer";
import { ReviewLayer } from "./review/ReviewLayer";
import type { ReviewTextEdit } from "./review/reviewTypes";

vi.mock("./PdfFileViewer", () => ({ PdfFileViewer: () => <p>PDF preview</p> }));
vi.mock("./ImageFileViewer", () => ({
  ImageFileViewer: () => <p>Image preview</p>,
}));
afterEach(cleanup);

function makeFile(name: string, body = "") {
  const path = "/work/" + name;
  return {
    path,
    contents: body,
    binary: !name.endsWith("html"),
    lines: body ? 1 : 0,
    tokens: body ? 4 : 0,
    size_bytes: Math.max(32, body.length),
    truncated: false,
  };
}

function open(name: string) {
  const file = makeFile(name);
  const path = file.path;
  return render(
    <FileViewer
      file={file}
      activePath={path}
      openPaths={[path]}
      loading={false}
      error={null}
      treeOpen={false}
      onToggleTree={vi.fn()}
      onSelectFile={vi.fn()}
      onCloseFile={vi.fn()}
      renderReview={(source, kind) => (
        <aside aria-label="File review">
          {kind} {source.path}
        </aside>
      )}
    />,
  );
}

it.each([
  ["book.pdf", "pdf"],
  ["poster.png", "image"],
  ["mock.html", "html"],
])("opens and closes a review of %s from Files", (name, kind) => {
  open(name);
  const button = screen.getByRole("button", { name: "Review file" });
  fireEvent.click(button);
  expect(screen.queryByText(/^Read-only · /)).toBeNull();
  expect(screen.getByLabelText("File review").textContent).toBe(
    kind + " /work/" + name,
  );
  fireEvent.click(button);
  expect(screen.queryByLabelText("File review")).toBeNull();
});

it("keeps documents outside the supported media in their usual reader", () => {
  open("plan.md");
  expect(screen.queryByRole("button", { name: "Review file" })).toBeNull();
});

const stagedEdit: ReviewTextEdit = {
  key: "html:1.0",
  page: 1,
  before: "Original title",
  after: "Staged replacement",
  anchor: { page: 1, x: 0.1, y: 0.1, width: 0.3, height: 0.1, key: "html:1.0", quote: "Original title" },
};

function renderFilesWithReview() {
  const files = {
    "/work/mock.html": makeFile("mock.html", "<h1>Original title</h1>"),
    "/work/other.html": makeFile("other.html", "<h1>Other</h1>"),
  };
  function Harness() {
    const [activePath, setActivePath] = useState<keyof typeof files>("/work/mock.html");
    return (
      <FileViewer
        file={files[activePath]}
        activePath={activePath}
        openPaths={Object.keys(files)}
        loading={false}
        error={null}
        treeOpen={false}
        onToggleTree={vi.fn()}
        onSelectFile={(next) => setActivePath(next as keyof typeof files)}
        onCloseFile={vi.fn()}
        renderReview={(source, kind) => (
          <ReviewLayer
            key={source.path}
            fileName={source.path.split("/").pop() ?? source.path}
            kind={kind}
            versions={[{ number: 1, author: "File" }]}
            version={1}
            notes={[]}
            onVersionChange={vi.fn()}
            onCreateNote={vi.fn().mockResolvedValue("t1")}
            onReply={vi.fn().mockResolvedValue(undefined)}
            onResolve={vi.fn().mockResolvedValue(undefined)}
            onDelete={vi.fn().mockResolvedValue(undefined)}
            onKeep={vi.fn().mockResolvedValue(undefined)}
            onSend={vi.fn().mockResolvedValue(undefined)}
            onSaveEdits={vi.fn().mockResolvedValue(undefined)}
            renderCanvas={(controls) => (
              <div>
                <button type="button" onClick={() => controls.onTextEdit(stagedEdit)}>
                  Stage replacement
                </button>
                <span>
                  {controls.pendingEdits.find((e) => e.key === stagedEdit.key)?.after ?? "Original title"}
                </span>
                {controls.card}
              </div>
            )}
          />
        )}
      />
    );
  }
  render(<Harness />);
  fireEvent.click(screen.getByRole("button", { name: "Review file" }));
  fireEvent.click(screen.getByRole("button", { name: "Stage replacement" }));
  expect(screen.getByText("1 text edit not saved")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save as v2" })).toBeTruthy();
  expect(screen.getByText("Staged replacement")).toBeTruthy();
}

it("retains staged review edits when toggling Review off and back on", () => {
  renderFilesWithReview();
  fireEvent.click(screen.getByRole("button", { name: "Review file" }));
  fireEvent.click(screen.getByRole("button", { name: "Review file" }));
  expect(screen.getByText("1 text edit not saved")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save as v2" })).toBeTruthy();
  expect(screen.getByText("Staged replacement")).toBeTruthy();
});

it("retains staged review edits per file when switching tabs and returning", () => {
  renderFilesWithReview();
  fireEvent.click(screen.getByText("other.html"));
  expect(screen.queryByText("Save as v2")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Review file" }));
  expect(screen.queryByText("Staged replacement")).toBeNull();
  fireEvent.click(screen.getByText("mock.html"));
  if (!screen.queryByText("1 text edit not saved")) {
    fireEvent.click(screen.getByRole("button", { name: "Review file" }));
  }
  expect(screen.getByText("1 text edit not saved")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save as v2" })).toBeTruthy();
  expect(screen.getByText("Staged replacement")).toBeTruthy();
});

it("retains staged review edits when switching an HTML file to Preview and back", () => {
  renderFilesWithReview();
  fireEvent.click(screen.getByRole("button", { name: /preview/i }));
  expect(screen.queryByText("Save as v2")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Review file" }));
  expect(screen.getByText("1 text edit not saved")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save as v2" })).toBeTruthy();
  expect(screen.getByText("Staged replacement")).toBeTruthy();
});
