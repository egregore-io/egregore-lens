// @vitest-environment jsdom
import { vi, describe, it, expect, beforeAll, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
beforeAll(() => {
  // FileTreePane uses ResizeObserver internally; stub it for jsdom
  global.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

import { FileTreePane } from "./FileTreePane";

describe("FileTreePane skeleton", () => {
  afterEach(() => { cleanup(); });

  const baseProps = {
    tree: null,
    loading: false,
    error: null,
    activePath: null,
    onOpenFile: vi.fn(),
  };

  it("shows skeleton when loading with no tree", () => {
    render(<FileTreePane {...baseProps} loading={true} tree={null} />);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("shows text status when loading but tree exists", () => {
    const tree = { name: "root", path: "/", is_dir: true, children: [] };
    render(<FileTreePane {...baseProps} loading={true} tree={tree} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("Loading Egregore file tree...")).toBeTruthy();
  });

  it("shows empty label when not loading and no tree", () => {
    render(<FileTreePane {...baseProps} loading={false} tree={null} />);
    expect(screen.getByText("No file manager tree available.")).toBeTruthy();
  });
});
