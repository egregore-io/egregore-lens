// @vitest-environment jsdom
import { vi, describe, it, expect, beforeAll, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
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
    expect(
      screen.getByRole("status", { name: "Loading Egregore file tree..." }),
    ).toBeTruthy();
  });

  it("shows empty label when not loading and no tree", () => {
    render(<FileTreePane {...baseProps} loading={false} tree={null} />);
    expect(screen.getByText("No file manager tree available.")).toBeTruthy();
  });

  it("makes file rows draggable with application/x-lens-file-path and keeps directories non-draggable", () => {
    const tree = {
      name: "root",
      path: "/home/user/repo",
      is_dir: true,
      children: [
        { name: "spec.md", path: "/home/user/repo/spec.md", is_dir: false },
      ],
    };
    render(<FileTreePane {...baseProps} tree={tree} />);
    const dirBtn = screen.getByTitle("/home/user/repo");
    const fileBtn = screen.getByTitle("/home/user/repo/spec.md");

    expect(dirBtn.getAttribute("draggable")).not.toBe("true");
    expect(fileBtn.getAttribute("draggable")).toBe("true");

    const setData = vi.fn();
    const dataTransfer = { setData, effectAllowed: "none" };
    fileBtn.dispatchEvent(
      Object.assign(new Event("dragstart", { bubbles: true, cancelable: true }), { dataTransfer }),
    );
    expect(setData).toHaveBeenCalledWith("application/x-lens-file-path", "/home/user/repo/spec.md");
  });

  it("exposes Open, Open in right rail, Copy path, and Open in default application in the file context menu", async () => {
    const onOpenFile = vi.fn();
    const onOpenInRightRail = vi.fn();
    const onOpenDefault = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const tree = {
      name: "repo",
      path: "/home/user/repo",
      is_dir: true,
      children: [
        { name: "spec.md", path: "/home/user/repo/spec.md", is_dir: false },
      ],
    };
    render(
      <FileTreePane
        {...baseProps}
        tree={tree}
        onOpenFile={onOpenFile}
        onOpenInRightRail={onOpenInRightRail}
        onOpenDefault={onOpenDefault}
      />,
    );
    const fileBtn = screen.getByTitle("/home/user/repo/spec.md");
    fireEvent.contextMenu(fileBtn);
    expect(await screen.findByRole("menuitem", { name: "Open" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Open in right rail" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Copy path" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Open in default application" })).toBeTruthy();

    fireEvent.click(screen.getByRole("menuitem", { name: "Open in right rail" }));
    expect(onOpenInRightRail).toHaveBeenCalledWith("/home/user/repo/spec.md");
  });
});
