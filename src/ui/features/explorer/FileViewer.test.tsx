// @vitest-environment jsdom
import { vi, describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { FileViewer } from "./FileViewer";

const baseProps = {
  file: null,
  openFiles: [],
  activePath: null,
  loading: false,
  error: null,
  treeOpen: false,
  onToggleTree: vi.fn(),
  onSelectFile: vi.fn(),
  onCloseFile: vi.fn(),
};

describe("FileViewer skeleton", () => {
  afterEach(() => { cleanup(); });

  it("shows doc skeleton when loading a file", () => {
    render(<FileViewer {...baseProps} loading={true} />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("status").getAttribute("aria-label")).toBe("Loading file");
  });

  it("does not show skeleton when not loading", () => {
    render(<FileViewer {...baseProps} loading={false} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("No file open")).toBeTruthy();
  });
});
