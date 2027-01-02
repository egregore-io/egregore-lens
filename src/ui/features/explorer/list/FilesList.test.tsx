// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { FilesList } from "./FilesList";
import { FolderMenu } from "./FolderMenu";
import { FileRow } from "./FileRow";
import { OpenFilesContext, type FileRowActions, type OpenFiles } from "./fileListContext";
import { fileKind } from "./FileKindIcon";
import { findFiles, outermost, useFileSearch } from "./useFileSearch";
import { announceFolderChange, useFolderRevision } from "./folderChanges";
import { isAbsoluteLocalPath, isInside } from "@/files/paths";
import { forgetFile, rememberFile, whenOpened } from "./recentFiles";

const runtime = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/runtime", () => ({ useLensRuntimeOptional: () => runtime.current }));

const openFiles = (overrides: Partial<OpenFiles> = {}): OpenFiles => ({
  paths: ["/repo/notes.md", "/repo/crew.csv"],
  activePath: "/repo/notes.md",
  unsaved: new Set(["/repo/notes.md"]),
  pinned: false,
  busy: false,
  select: vi.fn(),
  close: vi.fn(),
  release: vi.fn((_path, _action, run) => run()),
  openCreated: vi.fn(),
  ...overrides,
});
const rowActions = (overrides: Partial<FileRowActions> = {}): FileRowActions => ({
  unsaved: new Set(["/repo/notes.md"]),
  naming: null,
  commitName: vi.fn(async () => null),
  cancelNaming: vi.fn(),
  rename: vi.fn(),
  ...overrides,
});
function show(files: OpenFiles, actions: FileRowActions, onOpenPath = vi.fn(), onGoTo = vi.fn()) {
  render(
    <OpenFilesContext.Provider value={files}>
      <FilesList actionsFor={() => actions} workingFolder="/repo" onOpenPath={onOpenPath} onGoTo={onGoTo} onNew={vi.fn()}
        projects={<FileRow path="/repo/docs/guide.pdf" place="folder" onOpen={() => onOpenPath("/repo/docs/guide.pdf")} />} />
    </OpenFilesContext.Provider>,
  );
  return onOpenPath;
}

describe("the Files list", () => {
  beforeEach(() => {
    window.localStorage.clear();
    runtime.current = null;
  });
  afterEach(cleanup);

  it("starts with the open files: the shown one, what is not saved, and a way to close each", () => {
    const files = openFiles();
    show(files, rowActions());
    const open = screen.getByRole("region", { name: "Open files" });
    expect(within(open).getByRole("button", { name: /^notes\.md/ }).getAttribute("aria-current")).toBe("true");
    expect(within(open).getAllByRole("img", { name: "Not saved" })).toHaveLength(1);
    fireEvent.click(within(open).getByRole("button", { name: "crew.csv" }));
    expect(files.select).toHaveBeenCalledExactlyOnceWith("/repo/crew.csv");
    fireEvent.click(within(open).getByRole("button", { name: "Close crew.csv" }));
    expect(files.close).toHaveBeenCalledExactlyOnceWith("/repo/crew.csv");
    fireEvent.keyDown(within(open).getByRole("button", { name: /^notes\.md/ }), { key: "w", ctrlKey: true });
    expect(files.close).toHaveBeenLastCalledWith("/repo/notes.md");
  });

  it("shows the last files while nothing is open", () => {
    rememberFile("/repo/old.md", Date.now() - 5 * 60_000);
    const open = show(openFiles({ paths: [], activePath: null }), rowActions());
    const recent = screen.getByRole("region", { name: "Last used files" });
    expect(within(recent).getByText("5 min ago")).toBeTruthy();
    fireEvent.click(within(recent).getByRole("button", { name: /^old\.md(?!:)/ }));
    expect(open).toHaveBeenCalledExactlyOnceWith("/repo/old.md");
  });

  it("renames from the row's menu and from F2, in the row that was asked", async () => {
    const actions = rowActions();
    show(openFiles(), actions);
    fireEvent.click(screen.getByRole("button", { name: "guide.pdf: rename and more" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    expect(actions.rename).toHaveBeenCalledExactlyOnceWith("/repo/docs/guide.pdf", "folder");
    fireEvent.keyDown(screen.getByRole("button", { name: "crew.csv", hidden: true }), { key: "F2" });
    expect(actions.rename).toHaveBeenLastCalledWith("/repo/crew.csv", "open");
  });

  it("says what a new name leaves behind before it is given", async () => {
    let tell!: (sentence: string) => void;
    const actions = rowActions({
      naming: { kind: "rename", path: "/repo/crew.csv", place: "open" },
      leftBehind: vi.fn(() => new Promise<string>((resolve) => { tell = resolve; })),
    });
    show(openFiles(), actions);
    const field = screen.getByRole("textbox", { name: "Name of the file" });
    fireEvent.change(field, { target: { value: "people.csv" } });
    fireEvent.keyDown(field, { key: "Enter" });
    tell("Its 2 comments and earlier versions stay with the old name.");
    expect((await screen.findByRole("status", { name: "" })).textContent).toBe("Its 2 comments and earlier versions stay with the old name.");
    expect(actions.commitName).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(actions.commitName).toHaveBeenCalledExactlyOnceWith("people.csv"));
  });

  it("marks only what is not saved with a dot", () => {
    show(openFiles({ paths: ["/repo/notes.md", "/repo/docs/guide.pdf"] }), rowActions());
    expect(screen.getAllByRole("img").map((mark) => mark.getAttribute("aria-label"))).toEqual(["Not saved"]);
  });

  it("offers a menu entry only for what this file has", async () => {
    show(openFiles(), rowActions({ inAgentFiles: new Set(["/repo/crew.csv"]), leaveAgentFiles: vi.fn(), hasVersions: () => false, showVersions: vi.fn() }));
    fireEvent.contextMenu(screen.getByRole("button", { name: /^crew\.csv/ }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Open", "Open in rail", "Open tab", "Rename", "Copy path", "Remove from the agent's files", "Close",
    ]);
  });

  it("finds files of the working folder by name and opens the first with Enter", async () => {
    runtime.current = {
      projects: { list: async () => ({ projects: [] }), get: async () => { throw new Error("none"); } },
      workspace: {
        readTree: vi.fn(async () => ({ path: "/repo", root: {
          name: "repo", path: "/repo", is_dir: true,
          children: [{ name: "docs", path: "/repo/docs", is_dir: true, children: [
            { name: "crew-list.md", path: "/repo/docs/crew-list.md", is_dir: false },
          ] }],
        } })),
      },
    };
    const open = show(openFiles(), rowActions());
    const field = screen.getByRole("textbox", { name: "Find or paste a path" });
    fireEvent.change(field, { target: { value: "crew" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /^crew-list\.md(?!:)/ })).toBeTruthy());
    expect(screen.queryByRole("region", { name: "Open files" })).toBeNull();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(open).toHaveBeenCalledExactlyOnceWith("/repo/crew.csv");
  });

  it("reads the folders again for another working folder and after a change in one", async () => {
    const readTree = vi.fn(async (path: string) => ({ path, root: { name: "x", path, is_dir: true, children: [] } }));
    runtime.current = { projects: { list: async () => ({ projects: [] }) }, workspace: { readTree } };
    const none: string[] = [];
    const view = renderHook(({ query, folder }) => useFileSearch(query, none, folder), {
      initialProps: { query: "a", folder: "/one" },
    });
    await waitFor(() => expect(view.result.current.reading).toBe(false));
    view.rerender({ query: "", folder: "/one" });
    view.rerender({ query: "a", folder: "/one" });
    await act(async () => {});
    expect(readTree.mock.calls.map(([path]) => path)).toEqual(["/one"]);
    view.rerender({ query: "a", folder: "/two" });
    await waitFor(() => expect(readTree.mock.calls.map(([path]) => path)).toEqual(["/one", "/two"]));
    await waitFor(() => expect(view.result.current.reading).toBe(false));
    act(() => announceFolderChange("/two/docs"));
    await waitFor(() => expect(readTree.mock.calls.map(([path]) => path)).toEqual(["/one", "/two", "/two"]));
  });

  it("walks from the search down the rows and back with the arrow keys", () => {
    show(openFiles(), rowActions());
    const field = screen.getByRole("textbox", { name: "Find or paste a path" });
    field.focus();
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toContain("notes.md");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toContain("crew.csv");
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(field);
  });
});

describe("a full path in the search", () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(cleanup);
  const entry = (path: string, is_dir = false) => ({ name: path.split(/[\\/]/).pop()!, path, is_dir, node_type: is_dir ? "directory" : "file" });
  const readTree = vi.fn(async (path: string) => {
    if (path !== "/etc/" && path !== "~/") throw new Error("No such folder");
    const real = path === "~/" ? "/home/me" : "/etc";
    return { path: real, root: { ...entry(real, true), children: [entry(`${real}/hosts`), entry(`${real}/hostname`), entry(`${real}/house`, true), entry(`${real}/passwd`)] } };
  });
  const paste = (text: string) => fireEvent.change(screen.getByRole("textbox", { name: "Find or paste a path" }), { target: { value: text } });
  const shown = () => within(screen.getByRole("region", { name: "Path" })).getAllByRole("button").map((row) => row.textContent);

  it("offers to open it first, then what begins like it, also outside the project", async () => {
    runtime.current = { workspace: { readTree } };
    const goTo = vi.fn(), open = vi.fn();
    show(openFiles(), rowActions(), open, goTo);
    paste(" /etc/ho\n");
    expect(shown()).toEqual(["hoOpen"]);
    await waitFor(() => expect(shown()).toEqual(["hoOpen", "house", "hostname", "hosts"]));
    fireEvent.click(screen.getByRole("button", { name: "hosts" }));
    expect(goTo).toHaveBeenLastCalledWith("/etc/hosts");
    paste('"/etc/hosts"');
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Find or paste a path" }), { key: "Enter" });
    expect(goTo).toHaveBeenLastCalledWith("/etc/hosts");
    expect(goTo).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
  });

  it("goes on into a folder, and knows the home folder and Windows disks", async () => {
    runtime.current = { workspace: { readTree } };
    const goTo = vi.fn();
    show(openFiles(), rowActions(), vi.fn(), goTo);
    paste("~/hou");
    fireEvent.click(await screen.findByRole("button", { name: "house" }));
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Find or paste a path" }).value).toBe("/home/me/house/");
    expect(goTo).not.toHaveBeenCalled();
    paste("C:\\work\\plan.md");
    fireEvent.click(screen.getByRole("button", { name: /^plan\.md/ }));
    expect(goTo).toHaveBeenCalledExactlyOnceWith("C:\\work\\plan.md");
  });
});

describe("what the list knows of a file", () => {
  beforeEach(() => window.localStorage.clear());

  it("tells kinds of files apart by their names", () => {
    const names = ["a.md", "a.ts", "a.csv", "a.json", "a.png", "a.pdf", "a.html", "a.pptx", "LICENSE"];
    expect(names.map(fileKind)).toEqual(["text", "code", "table", "data", "picture", "pdf", "page", "slides", "text"]);
  });

  it("puts names before folders on the way, and short paths first", () => {
    expect(findFiles(["/r/rail/deep/a.ts", "/r/docs/left-rail.md", "/r/rail.css", "/r/b.ts"], "rail"))
      .toEqual(["/r/rail.css", "/r/docs/left-rail.md", "/r/rail/deep/a.ts"]);
  });

  it("knows folders inside others on both kinds of disk", () => {
    expect(outermost(["/repo/", "/repo/docs", "/repo2"])).toEqual(["/repo", "/repo2"]);
    expect(outermost(["C:\\repo\\sub", "C:\\repo", "C:\\repo2", "c:/repo/other", "c:/Repo/"])).toEqual(["C:\\repo", "C:\\repo2"]);
    expect(isInside("C:\\a.md", "C:\\")).toBe(true);
    expect(["/repo/a.md", "C:\\repo\\a.md", "C:/repo"].every(isAbsoluteLocalPath)).toBe(true);
    expect(["a.md", "C:a.md", "//host/a", "/repo/../a", "C:\\repo\\..\\a"].some(isAbsoluteLocalPath)).toBe(false);
  });

  it("tells every spelling of a Windows folder that a file in it changed", () => {
    const revision = renderHook(() => [useFolderRevision("c:/Repo/docs/"), useFolderRevision("C:\\repo\\docs2"), useFolderRevision("/Repo")]);
    act(() => announceFolderChange("C:\\repo\\docs"));
    act(() => announceFolderChange("/repo"));
    expect(revision.result.current).toEqual([1, 0, 0]);
  });

  it("keeps a renamed file among the last ones, once, and survives a broken record", () => {
    window.localStorage.setItem("lens.files.recent", "{");
    rememberFile("/r/a.md", 1);
    rememberFile("/r/b.md", 2);
    rememberFile("/r/a.md", 3);
    forgetFile("/r/a.md", "/r/c.md");
    expect(JSON.parse(window.localStorage.getItem("lens.files.recent")!)).toEqual([
      { path: "/r/c.md", at: 3 }, { path: "/r/b.md", at: 2 },
    ]);
  });

  it("says when a file was used in the words people use", () => {
    const noon = new Date(2024, 4, 15, 12).getTime();
    expect([0, 7, 125].map((minutes) => whenOpened(noon - minutes * 60_000, noon))).toEqual(["Just now", "7 min ago", "2 h ago"]);
    expect(whenOpened(noon - 14 * 3_600_000, noon)).toBe("Yesterday");
  });

  it("FolderMenu navigates folder rows with ArrowDown, End, and Home", async () => {
    runtime.current = {
      workspace: {
        readTree: vi.fn(async () => ({
          root: {
            path: "/repo/docs",
            is_dir: true,
            children: [
              { name: "alpha.md", path: "/repo/docs/alpha.md", is_dir: false },
              { name: "beta.md", path: "/repo/docs/beta.md", is_dir: false },
            ],
          },
        })),
      },
    };
    render(<FolderMenu folder="/repo/docs" activePath="/repo/docs/alpha.md" onOpen={vi.fn()} />);
    const alpha = await screen.findByRole("button", { name: "alpha.md" });
    const beta = screen.getByRole("button", { name: "beta.md" });
    alpha.focus();
    fireEvent.keyDown(alpha, { key: "ArrowDown" });
    expect(document.activeElement).toBe(beta);
    fireEvent.keyDown(beta, { key: "Home" });
    expect(document.activeElement?.textContent).toContain("repo");
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(beta);
  });
});
