// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { FileViewer } from "./FileViewer";

vi.mock("./PdfFileViewer", () => ({ PdfFileViewer: () => <p>PDF preview</p> }));
vi.mock("./ImageFileViewer", () => ({
  ImageFileViewer: () => <p>Image preview</p>,
}));
afterEach(cleanup);

function open(name: string) {
  const path = "/work/" + name;
  const file = {
    path,
    contents: "",
    binary: !name.endsWith("html"),
    lines: 0,
    tokens: 0,
    size_bytes: 32,
    truncated: false,
  };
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
