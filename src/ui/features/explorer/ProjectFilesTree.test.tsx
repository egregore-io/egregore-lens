// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import type { FileTreeNode } from "@/lib/types";
import { ProjectFilesTree } from "./ProjectFilesTree";

const { list, get, readTree, useRuntime } = vi.hoisted(() => ({
  list: vi.fn(),
  get: vi.fn(),
  readTree: vi.fn(),
  useRuntime: vi.fn(),
}));
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: useRuntime, lensRuntimeVisit: () => 1 }));

function resource(projectId: string, label: string, path: string, overrides = {}) {
  return { id: label, project_id: projectId, label, path, kind: "folder", role: "supporting", metadata: {}, ...overrides };
}

function child(path: string, is_dir = false, name = path.split("/").at(-1) ?? ""): FileTreeNode {
  return { name, path, is_dir };
}

function tree(path: string, ...children: FileTreeNode[]) {
  return { path, root: { ...child(path, true), children }, updated_at: 0 };
}

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  vi.resetAllMocks();
  useRuntime.mockReturnValue({ projects: { list, get }, workspace: { readTree } });
  list.mockResolvedValue({ projects: [{ id: "alpha", name: "Alpha" }, { id: "beta", name: "Beta" }] });
});
afterEach(cleanup);

describe("Editor project files", () => {
  it("keeps folders as disclosures and opens a file directly under its linked project", async () => {
    document.documentElement.dataset.lensMobile = "true";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    try {
      const onOpenFile = vi.fn();
      const path = "/alpha/README.md";
      get.mockResolvedValue({ project: { id: "alpha" }, resources: [resource("alpha", "Alpha folder", "/alpha")] });
      readTree.mockResolvedValue(tree("/alpha", child(path)));
      const readFile = vi.fn().mockResolvedValue({ path, automatic_preview: true, contents: "A project note" });
      useRuntime.mockReturnValue({ projects: { list, get }, workspace: { readTree, readFile } });
      render(<ProjectFilesTree onOpenFile={onOpenFile} />);
      fireEvent.click(await screen.findByRole("button", { name: "Alpha" }));
      const file = await screen.findByRole("button", { name: "README.md" });
      fireEvent.click(file);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(readFile).not.toHaveBeenCalled();
      expect(onOpenFile.mock.calls).toEqual([[path]]);
    } finally {
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });

  it("lists a linked folder and the working folder of a Windows disk", async () => {
    get.mockResolvedValue({ project: { id: "alpha" }, resources: [resource("alpha", "", "C:\\work")] });
    readTree.mockImplementation(async (path: string) => tree(path, child(`${path}\\a.md`, false, "a.md")));
    const onOpenFile = vi.fn();
    render(<ProjectFilesTree onOpenFile={onOpenFile} workingFolder={{ path: "D:\\jobs\\today", home: false, error: null }} />);
    fireEvent.click(await screen.findByRole("button", { name: "Alpha" }));
    expect(await screen.findByRole("button", { name: "work" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "today" })).toBeTruthy();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "a.md" })).toHaveLength(2));
    fireEvent.click(screen.getAllByRole("button", { name: "a.md" })[0]!);
    expect(onOpenFile).toHaveBeenCalledExactlyOnceWith("C:\\work\\a.md");
  });

  it("reads only an expanded project and each expanded directory, then opens the selected file", async () => {
    const onOpenFile = vi.fn();
    get.mockResolvedValue({ project: { id: "alpha" }, resources: [resource("alpha", "Alpha folder", "/alpha")] });
    readTree.mockResolvedValueOnce(tree("/alpha", child("/alpha/src", true), child("/alpha/README.md")))
      .mockResolvedValueOnce(tree("/alpha/src", child("/alpha/src/main.ts")));
    render(<ProjectFilesTree onOpenFile={onOpenFile} activePath="/alpha/README.md" />);

    const alpha = await screen.findByRole("button", { name: "Alpha" });
    expect(get).not.toHaveBeenCalled();
    expect(readTree).not.toHaveBeenCalled();
    fireEvent.click(alpha);
    const readme = await screen.findByRole("button", { name: "README.md" });
    expect(readme.getAttribute("aria-current")).toBe("true");
    expect(get.mock.calls).toEqual([["alpha"]]);
    expect(readTree.mock.calls).toEqual([["/alpha", { maxDepth: 1, maxItems: 110 }]]);
    expect(onOpenFile).not.toHaveBeenCalled();
    fireEvent.click(readme);
    click("src");
    fireEvent.click(await screen.findByRole("button", { name: "main.ts" }));
    expect(onOpenFile.mock.calls).toEqual([["/alpha/README.md"], ["/alpha/src/main.ts"]]);
    expect(readTree.mock.calls.map(([path]) => path)).toEqual(["/alpha", "/alpha/src"]);
  });

  it("does not read sibling roots, admit non-workspaces, or offer symlink targets outside the linked directory", async () => {
    const onOpenFile = vi.fn();
    get.mockResolvedValue({
      project: { id: "alpha" },
      resources: [
        resource("alpha", "Sources", "/alpha", { kind: "repo" }),
        resource("alpha", "Notes", "/notes"),
        resource("alpha", "Internal", "/internal", { role: "session_internal" }),
        resource("alpha", "Private", "/private", { metadata: { lens_internal: true } }),
        resource("alpha", "Not a folder", "/attachment", { kind: "file" }),
        resource("alpha", "Relative", "relative-folder"),
        resource("beta", "Wrong project", "/beta"),
      ],
    });
    readTree.mockResolvedValueOnce(tree("/alpha",
      child("/alpha/safe.md"), child("/outside/sensitive.md", false, "escape.md"),
      child("/outside", true, "escape"), child("/alpha/src", true)))
      .mockResolvedValueOnce(tree("/elsewhere", child("/elsewhere/no.md")));
    render(<ProjectFilesTree onOpenFile={onOpenFile} />);
    fireEvent.click(await screen.findByRole("button", { name: "Alpha" }));
    const sources = await screen.findByRole("button", { name: "Sources" });
    expect(screen.getByRole("button", { name: "Notes" })).toBeTruthy();
    for (const name of ["Internal", "Private", "Not a folder", "Relative", "Wrong project"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(readTree).not.toHaveBeenCalled();
    fireEvent.click(sources);
    await screen.findByRole("button", { name: "safe.md" });
    expect(screen.queryByRole("button", { name: "escape.md" })).toBeNull();
    expect(screen.queryByRole("button", { name: "escape" })).toBeNull();
    click("src");
    await screen.findByText("This folder now points somewhere else.");
    expect(screen.queryByRole("button", { name: "no.md" })).toBeNull();
    expect(readTree.mock.calls.map(([path]) => path)).toEqual(["/alpha", "/alpha/src"]);
    expect(onOpenFile).not.toHaveBeenCalled();
  });

  it("drops an in-flight folder response when a project refresh removes the link", async () => {
    let finish!: (result: ReturnType<typeof tree>) => void;
    get.mockResolvedValueOnce({ project: { id: "alpha" }, resources: [resource("alpha", "Alpha folder", "/alpha")] })
      .mockResolvedValueOnce({ project: { id: "alpha" }, resources: [] });
    readTree.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    render(<ProjectFilesTree onOpenFile={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Alpha" }));
    await waitFor(() => expect(readTree).toHaveBeenCalledTimes(1));
    fireEvent(window, new Event(LENS_PROJECTS_REFRESH_EVENT));
    await screen.findByText("No linked folders. Link a folder in Projects first.");
    await act(async () => { finish(tree("/alpha", child("/alpha/retired.md"))); });
    expect(screen.queryByRole("button", { name: "retired.md" })).toBeNull();
  });

  it("offers Retry for a refused directory read and handles unavailable runtime doors", async () => {
    get.mockResolvedValue({ project: { id: "alpha" }, resources: [resource("alpha", "Alpha folder", "/alpha")] });
    readTree.mockRejectedValueOnce(new Error("permission denied"))
      .mockResolvedValueOnce(tree("/alpha", child("/alpha/ready.md")));
    const props = { onOpenFile: vi.fn() };
    const { rerender } = render(<ProjectFilesTree {...props} />);
    fireEvent.click(await screen.findByRole("button", { name: "Alpha" }));
    await screen.findByText("Could not read this folder.");
    click("Retry");
    await screen.findByRole("button", { name: "ready.md" });
    useRuntime.mockReturnValue({ workspace: {} });
    rerender(<ProjectFilesTree {...props} />);
    const projectFiles = within(screen.getByRole("region", { name: "Project files" }));
    expect(projectFiles.getByText("Project folders are unavailable.")).toBeTruthy();
    expect(projectFiles.queryByRole("button", { name: "ready.md" })).toBeNull();
  });
});

describe("Files rail tree navigation (files-v5a)", () => {
  it("follows each visit down to the file without undoing manual collapse on unrelated renders", async () => {
    get.mockImplementation(async (id: string) => ({
      project: { id }, resources: [resource(id, id + " folder", "/" + id)],
    }));
    readTree.mockImplementation(async (path: string) => path === "/alpha"
      ? tree(path, child("/alpha/src", true))
      : tree(path, child(path + "/index.ts")));
    const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    const scroll = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
    try {
      const onOpenFile = vi.fn();
      const view = (path: string, visit: number) => (
        <ProjectFilesTree onOpenFile={onOpenFile} activePath={path} followVisit={visit} />
      );
      const { rerender } = render(view("/alpha/src/index.ts", 1));
      const active = () => screen.findByRole("button", { current: true });
      expect((await active()).textContent).toBe("index.ts");
      expect(scroll.mock.contexts.at(-1)).toBe(await active());
      click("src");
      rerender(view("/alpha/src/index.ts", 1));
      expect(screen.queryByRole("button", { current: true })).toBeNull();
      rerender(view("/alpha/src/index.ts", 2));
      expect((await active()).textContent).toBe("index.ts");
      rerender(view("/beta/index.ts", 3));
      expect((await active()).closest("li")?.parentElement?.closest("li")?.textContent).toContain("beta folder");
      expect(scroll.mock.contexts.at(-1)).toBe(await active());
      expect(onOpenFile).not.toHaveBeenCalled();
    } finally {
      if (previous) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", previous);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });

  it("does not wait for a stalled project or open its stale match after switching tabs", async () => {
    const alpha = { project: { id: "alpha" }, resources: [resource("alpha", "Alpha folder", "/alpha")] };
    const beta = { project: { id: "beta" }, resources: [resource("beta", "Beta folder", "/beta")] };
    let finish!: (detail: typeof alpha) => void;
    const slow = new Promise<typeof alpha>((resolve) => { finish = resolve; });
    get.mockImplementation((id: string) => id === "alpha" ? slow : Promise.resolve(beta));
    readTree.mockResolvedValue(tree("/beta", child("/beta/b.md")));
    const { rerender } = render(<ProjectFilesTree onOpenFile={vi.fn()} activePath="/alpha/a.md" followVisit={1} />);
    await waitFor(() => expect(get).toHaveBeenCalledWith("alpha"));
    rerender(<ProjectFilesTree onOpenFile={vi.fn()} activePath="/beta/b.md" followVisit={2} />);
    expect((await screen.findByRole("button", { current: true })).textContent).toBe("b.md");
    await act(async () => { finish(alpha); });
    expect(screen.getByRole("button", { name: "Alpha" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("opens a drawer row on the first tap without opening a peek", async () => {
    document.documentElement.dataset.lensMobile = "true";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    try {
      const onOpenFile = vi.fn();
      get.mockResolvedValue({ project: { id: "alpha" }, resources: [resource("alpha", "Alpha folder", "/alpha")] });
      readTree.mockResolvedValue(tree("/alpha", child("/alpha/a.md")));
      render(<ProjectFilesTree onOpenFile={onOpenFile} directOpenOnTap />);
      fireEvent.click(await screen.findByRole("button", { name: "Alpha" }));
      fireEvent.click(await screen.findByRole("button", { name: "a.md" }));
      expect(onOpenFile.mock.calls).toEqual([["/alpha/a.md"]]);
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });

  it("reveals a file: opens its project and every folder above it, and marks open files with a dot", async () => {
    get.mockImplementation(async (id: string) => id === "alpha"
      ? { project: { id: "alpha" }, resources: [resource("alpha", "Alpha folder", "/alpha")] }
      : { project: { id: "beta" }, resources: [resource("beta", "Beta folder", "/beta")] });
    readTree.mockImplementation(async (path: string) => path === "/alpha"
      ? tree("/alpha", child("/alpha/src", true), child("/alpha/README.md"))
      : tree("/alpha/src", child("/alpha/src/main.ts"), child("/alpha/src/util.ts")));
    render(
      <ProjectFilesTree
        onOpenFile={vi.fn()}
        activePath="/alpha/src/main.ts"
        navigation={{ reveal: { path: "/alpha/src/main.ts", nonce: 1 }, openPaths: ["/alpha/src/main.ts"] }}
      />,
    );

    const main = await screen.findByRole("button", { name: /main\.ts/ });
    expect(main.getAttribute("aria-current")).toBe("true");
    expect(within(main).getByLabelText("Open")).toBeTruthy();
    expect(within(screen.getByRole("button", { name: /util\.ts/ })).queryByLabelText("Open")).toBeNull();
    expect(screen.queryByRole("button", { name: "Beta folder" })).toBeNull();
  });

  it("collapses the requested folder and reports folder changes for the strip and Up", async () => {
    const onFolderChange = vi.fn();
    get.mockResolvedValue({ project: { id: "alpha" }, resources: [resource("alpha", "Alpha folder", "/alpha")] });
    readTree.mockImplementation(async (path: string) => path === "/alpha"
      ? tree("/alpha", child("/alpha/src", true))
      : tree("/alpha/src", child("/alpha/src/main.ts")));
    const { rerender } = render(
      <ProjectFilesTree onOpenFile={vi.fn()} navigation={{ onFolderChange }} />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Alpha" }));
    fireEvent.click(await screen.findByRole("button", { name: "src" }));
    await screen.findByRole("button", { name: "main.ts" });
    expect(onFolderChange).toHaveBeenLastCalledWith({ path: "/alpha/src", open: true, linkedRoot: false });

    rerender(
      <ProjectFilesTree onOpenFile={vi.fn()} navigation={{ onFolderChange, collapse: { path: "/alpha/src", nonce: 2 } }} />,
    );
    await waitFor(() => expect(screen.queryByRole("button", { name: "main.ts" })).toBeNull());
    expect(screen.getByRole("button", { name: "src" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: "Alpha folder" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("a folder reveal with openSelf opens that folder too", async () => {
    get.mockResolvedValue({ project: { id: "alpha" }, resources: [resource("alpha", "Alpha folder", "/alpha")] });
    readTree.mockImplementation(async (path: string) => path === "/alpha"
      ? tree("/alpha", child("/alpha/src", true))
      : tree("/alpha/src", child("/alpha/src/main.ts")));
    render(
      <ProjectFilesTree onOpenFile={vi.fn()} navigation={{ reveal: { path: "/alpha/src", nonce: 3, openSelf: true } }} />,
    );
    expect(await screen.findByRole("button", { name: "main.ts" })).toBeTruthy();
  });
});
