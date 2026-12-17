// @vitest-environment jsdom
// T-1747: the project's own mock-ups folder is a built-in root of the Mock-ups pane.
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileTreeNode } from "@/lib/types";
import { DEFAULT_EXPERIMENTAL_SETTINGS, writeExperimentalSettings } from "@/stores/workbench/appChrome/experimentalSettings";
import { useProjectMockups } from "./mockupDiscovery";

const fixture = vi.hoisted(() => ({ runtime: null as Record<string, unknown> | null }));

vi.mock("@/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/runtime")>(),
  useLensRuntimeOptional: () => fixture.runtime,
}));

const HOME = "/data/projects/p1";
const ROOT = `${HOME}/mockups`;
const FOLDER = `${ROOT}/t1754-integrations-mockups`;

function file(path: string): FileTreeNode {
  return { name: path.split("/").pop()!, path, is_dir: false } as FileTreeNode;
}

function dir(path: string, children: FileTreeNode[]): FileTreeNode {
  return { name: path.split("/").pop()!, path, is_dir: true, children } as FileTreeNode;
}

const mockupsTree = dir(ROOT, [
  dir(FOLDER, [file(`${FOLDER}/.mockup-owner`), file(`${FOLDER}/index.html`), file(`${FOLDER}/integrations-v1.html`)]),
]);

function tree(path: string): FileTreeNode | null {
  if (path === ROOT) return mockupsTree;
  if (path === HOME) return dir(HOME, [mockupsTree]);
  return null;
}

function setup(resources: Array<Record<string, unknown>>, exists = true) {
  const readTree = vi.fn(async (path: string) => ({ path, updated_at: 1, root: tree(path) }));
  const mockupsPath = vi.fn(async (projectId: string) => ({ project_id: projectId, path: ROOT, exists }));
  fixture.runtime = {
    projects: {
      list: vi.fn(async () => ({ projects: [{ id: "p1", name: "Lens", created_at: 1, updated_at: 1, session_count: 0 }] })),
      get: vi.fn(async () => ({ project: { id: "p1", name: "Lens" }, resources })),
      mockupsPath,
    },
    workspace: { readTree },
  };
  return { readTree, mockupsPath };
}

afterEach(() => {
  fixture.runtime = null;
  writeExperimentalSettings(DEFAULT_EXPERIMENTAL_SETTINGS);
});

describe("useProjectMockups: project mock-ups folder", () => {
  it("lists the project folder's mock-ups with no registered resource, as one folder in the Mock-ups design", async () => {
    const { readTree, mockupsPath } = setup([]);
    const { result } = renderHook(() => useProjectMockups("p1", 1, false));
    await waitFor(() => expect(result.current.catalog.length).toBe(1));
    expect(mockupsPath).toHaveBeenCalledWith("p1");
    expect(readTree).toHaveBeenCalledWith(ROOT, { maxDepth: 4 });
    const [entry] = result.current.catalog;
    expect(entry!.path).toBe(`${FOLDER}/design-run.json`);
    expect(entry!.name).toBe("t1754-integrations-mockups");
    expect(entry!.relativePath).toBe("t1754-integrations-mockups");
  });

  it("lists each page when the Mock-ups design is off", async () => {
    writeExperimentalSettings({ ...DEFAULT_EXPERIMENTAL_SETTINGS, designRuns: false });
    setup([]);
    const { result } = renderHook(() => useProjectMockups("p1", 1, false));
    await waitFor(() => expect(result.current.catalog.length).toBe(2));
    expect(result.current.catalog.map((entry) => entry.path).sort()).toEqual([
      `${FOLDER}/index.html`,
      `${FOLDER}/integrations-v1.html`,
    ]);
  });

  it("lists no duplicates when the same folder is also registered as a resource", async () => {
    const { readTree } = setup([
      { id: "r1", project_id: "p1", kind: "folder", role: "primary", path: ROOT, metadata: {} },
      { id: "r2", project_id: "p1", kind: "folder", role: "supporting", path: HOME, metadata: {} },
    ]);
    const { result } = renderHook(() => useProjectMockups("p1", 1, false));
    await waitFor(() => expect(result.current.catalog.length).toBe(1));
    expect(readTree.mock.calls.map((call) => call[0]).sort()).toEqual([HOME, ROOT]);
    expect(result.current.catalog[0]!.path).toBe(`${FOLDER}/design-run.json`);
  });

  it("keeps registered resources working and skips a project folder that does not exist", async () => {
    const { readTree } = setup(
      [{ id: "r1", project_id: "p1", kind: "repo", role: "primary", path: HOME, metadata: {} }],
      false,
    );
    const { result } = renderHook(() => useProjectMockups("p1", 1, false));
    await waitFor(() => expect(result.current.catalog.length).toBe(1));
    expect(readTree.mock.calls.map((call) => call[0])).toEqual([HOME]);
  });

  it("still lists registered resources when the host has no mockupsPath (older host)", async () => {
    setup([{ id: "r1", project_id: "p1", kind: "repo", role: "primary", path: HOME, metadata: {} }]);
    delete (fixture.runtime!.projects as Record<string, unknown>).mockupsPath;
    const { result } = renderHook(() => useProjectMockups("p1", 1, false));
    await waitFor(() => expect(result.current.catalog.length).toBe(1));
  });
});
