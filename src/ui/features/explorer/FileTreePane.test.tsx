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

  it("keeps the file menu and opens on one phone tap", () => {
    document.documentElement.dataset.lensMobile = "true";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    try {
      const tree = { name: "notes.md", path: "/repo/notes.md", is_dir: false };
      const onOpenFile = vi.fn();
      render(<FileTreePane {...baseProps} tree={tree} onOpenFile={onOpenFile} />);
      const file = screen.getByTitle(tree.path);
      expect(file.getAttribute("draggable")).not.toBe("true");
      fireEvent.click(file);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(onOpenFile.mock.calls).toEqual([[tree]]);
      fireEvent.contextMenu(file);
      expect(screen.getByRole("menuitem", { name: "Copy path" })).toBeTruthy();
      expect(screen.getByRole("menuitem", { name: "Open" })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: "Open in rail" })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "Open tab" })).toBeNull();
    } finally {
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });

  it("reveals a virtualized working file through collapsed ancestors after loading", () => {
    const children = Array.from({ length: 70 }, (_, i) => ({
      name: String(i), path: "/repo/src/" + i, is_dir: false,
    }));
    const tree = {
      name: "repo", path: "/repo", is_dir: true,
      children: [{ name: "src", path: "/repo/src", is_dir: true, children }],
    };
    const { container, rerender } = render(<FileTreePane {...baseProps} tree={tree} />);
    const scroller = container.querySelector(".file-tree")!;
    Object.defineProperty(scroller, "clientHeight", { value: 78 });
    fireEvent.click(screen.getByTitle("/repo/src"));
    const selected = { ...baseProps, tree, activePath: children[69].path, followVisit: 1 };
    rerender(<FileTreePane {...selected} loading />);
    rerender(<FileTreePane {...selected} />);
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(screen.getByTitle(children[69].path).getAttribute("aria-current")).toBe("true");
  });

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

  it("sizes the virtual scroll range to the phone's taller tree rows", () => {
    const style = document.createElement("style");
    style.textContent = ".file-tree { --file-tree-row-height: 44px; }";
    document.head.append(style);
    try {
      const tree = {
        name: "repo", path: "/repo", is_dir: true,
        children: [{ name: "notes.md", path: "/repo/notes.md", is_dir: false }],
      };
      const { container } = render(<FileTreePane {...baseProps} tree={tree} />);
      expect(container.querySelector<HTMLElement>(".file-tree-virtual-space")?.style.height).toBe("88px");
    } finally {
      style.remove();
    }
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

  it("opens the selected file in place from the file context menu", async () => {
    const onOpenFile = vi.fn();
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
        onOpenDefault={onOpenDefault}
      />,
    );
    const fileBtn = screen.getByTitle("/home/user/repo/spec.md");
    fireEvent.contextMenu(fileBtn);
    expect(await screen.findByRole("menuitem", { name: "Open" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Copy path" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Open in default application" })).toBeTruthy();

    fireEvent.click(screen.getByRole("menuitem", { name: "Open" }));
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(tree.children[0]);
  });

  it("omits Sync to context while preserving Remove from context for synced files and File versions", async () => {
    const onRemoveFromContext = vi.fn().mockResolvedValue(undefined);
    const onOpenFileVersions = vi.fn();
    const tree = {
      name: "repo",
      path: "/home/user/repo",
      is_dir: true,
      children: [
        { name: "plain.md", path: "/home/user/repo/plain.md", is_dir: false },
        { name: "synced.md", path: "/home/user/repo/synced.md", is_dir: false },
      ],
    };
    render(
      <FileTreePane
        {...baseProps}
        tree={tree}
        syncedPaths={new Set(["/home/user/repo/synced.md"])}
        onRemoveFromContext={onRemoveFromContext}
        hasFileVersions={() => true}
        onOpenFileVersions={onOpenFileVersions}
      />,
    );

    fireEvent.contextMenu(screen.getByTitle("/home/user/repo/plain.md"));
    expect(await screen.findByRole("menuitem", { name: "File versions…" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Sync to context" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Remove from context" })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    fireEvent.contextMenu(screen.getByTitle("/home/user/repo/synced.md"));
    const removeItem = await screen.findByRole("menuitem", { name: "Remove from context" });
    expect(screen.queryByRole("menuitem", { name: "Sync to context" })).toBeNull();
    fireEvent.click(removeItem);
    expect(onRemoveFromContext).toHaveBeenCalledWith("/home/user/repo/synced.md");
  });

  it("supports keyboard tree navigation, folder expanded state, Escape filter clear, and error alert role", () => {
    const tree = {
      name: "repo",
      path: "/repo",
      is_dir: true,
      children: [
        {
          name: "src",
          path: "/repo/src",
          is_dir: true,
          children: [
            { name: "app.ts", path: "/repo/src/app.ts", is_dir: false },
          ],
        },
        { name: "readme.md", path: "/repo/readme.md", is_dir: false },
      ],
    };
    const { rerender } = render(<FileTreePane {...baseProps} tree={tree} />);

    const rootRow = screen.getByTitle("/repo");
    const srcRow = screen.getByTitle("/repo/src");
    const appRow = screen.getByTitle("/repo/src/app.ts");
    const readmeRow = screen.getByTitle("/repo/readme.md");

    expect(rootRow.getAttribute("aria-expanded")).toBe("true");
    expect(srcRow.getAttribute("aria-expanded")).toBe("true");
    expect(appRow.getAttribute("aria-expanded")).toBeNull();

    rootRow.focus();
    fireEvent.keyDown(rootRow, { key: "ArrowDown" });
    expect(document.activeElement).toBe(srcRow);

    // ArrowLeft collapses an expanded directory and keeps focus on it.
    fireEvent.keyDown(srcRow, { key: "ArrowLeft" });
    expect(srcRow.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTitle("/repo/src/app.ts")).toBeNull();

    // ArrowRight expands it; a second ArrowRight moves to its first child.
    fireEvent.keyDown(srcRow, { key: "ArrowRight" });
    expect(srcRow.getAttribute("aria-expanded")).toBe("true");
    const reopenedAppRow = screen.getByTitle("/repo/src/app.ts");
    fireEvent.keyDown(srcRow, { key: "ArrowRight" });
    expect(document.activeElement).toBe(reopenedAppRow);

    // ArrowLeft on a file moves focus to its parent directory.
    fireEvent.keyDown(reopenedAppRow, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(srcRow);

    // End / Home jump to the last and first visible rows.
    fireEvent.keyDown(srcRow, { key: "End" });
    expect(document.activeElement).toBe(readmeRow);
    fireEvent.keyDown(readmeRow, { key: "Home" });
    expect(document.activeElement).toBe(rootRow);

    // Escape clears a non-empty filter input.
    const filterInput = screen.getByRole("textbox", { name: "Filter files" }) as HTMLInputElement;
    fireEvent.change(filterInput, { target: { value: "readme" } });
    expect(screen.queryByTitle("/repo/src/app.ts")).toBeNull();
    fireEvent.keyDown(filterInput, { key: "Escape" });
    expect(filterInput.value).toBe("");
    expect(screen.getByTitle("/repo/src/app.ts")).toBeTruthy();

    rerender(<FileTreePane {...baseProps} tree={tree} error="Could not read directory." />);
    expect(screen.getByRole("alert").textContent).toBe("Could not read directory.");
  });
});
