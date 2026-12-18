// @vitest-environment jsdom
// T-1806: each OS window saves its own layout and surface state under its own keys; a
// window's layout written this session survives a storage failure (the T-1724 pattern),
// and a Files tab's unsaved edits travel with it to another window as kept drafts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetWindowLayout,
  readWindowLayout,
  resetOsWindowsForTests,
  windowLayoutStorageKey,
  windowSurfaceStateStorageKey,
  writeWindowLayout,
} from "@/stores/workbench/windows/osWindows";
import { TILING_LAYOUT_STORAGE_KEY } from "@/stores/workbench/layout/persistence";
import { SURFACE_STATE_STORAGE_KEY } from "@/stores/workbench/engine/surfaceStateSlice";
import {
  clearRelocatedTextEditSnapshot,
  clearSurfaceSuspended,
  isSurfacePreserving,
  peekRelocatedTextEditSnapshot,
  saveRelocatedTextEditSnapshot,
} from "@/stores/workbench/explorer/previewPlacement";
import { exportTabState, importTabState } from "@/stores/workbench/windows/tabStateCarriers";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { unsavedFileEdits } from "./fileEditCarrier";

const POPOUT = "popout-11111111-2222-3333-4444-555555555555";

beforeEach(() => window.localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetOsWindowsForTests();
  window.localStorage.clear();
});

describe("per-window persistence", () => {
  it("the main window keeps the existing keys; each pop-out has its own", () => {
    expect(windowLayoutStorageKey("main")).toBe(TILING_LAYOUT_STORAGE_KEY);
    expect(windowSurfaceStateStorageKey("main")).toBe(SURFACE_STATE_STORAGE_KEY);
    expect(windowLayoutStorageKey(POPOUT)).toBe(`${TILING_LAYOUT_STORAGE_KEY}::window:${POPOUT}`);
    expect(windowSurfaceStateStorageKey(POPOUT)).toBe(`${SURFACE_STATE_STORAGE_KEY}::window:${POPOUT}`);
  });

  it("a layout written this session survives a failed write and a denied read", () => {
    const save = vi.fn(async () => true);
    vi.stubGlobal("lensElectron", { saveWindowLayout: save });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    writeWindowLayout(POPOUT, '{"v":1}');
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(readWindowLayout(POPOUT)).toBe('{"v":1}');
    // ...and Lens main has a second copy for the next start.
    expect(save).toHaveBeenCalledWith('{"v":1}');
  });

  it("the main window's layout is never mirrored to Lens main", () => {
    const save = vi.fn(async () => true);
    vi.stubGlobal("lensElectron", { saveWindowLayout: save });
    writeWindowLayout("main", '{"v":1}');
    expect(save).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(TILING_LAYOUT_STORAGE_KEY)).toBe('{"v":1}');
  });

  it("a forgotten pop-out leaves nothing behind", () => {
    writeWindowLayout(POPOUT, '{"v":1}');
    window.localStorage.setItem(windowSurfaceStateStorageKey(POPOUT), "{}");
    forgetWindowLayout(POPOUT);
    expect(readWindowLayout(POPOUT)).toBeNull();
    expect(window.localStorage.getItem(windowSurfaceStateStorageKey(POPOUT))).toBeNull();
  });
});

describe("a Files tab's unsaved edits move with it", () => {
  const files = { id: "surface-files", kind: "files", title: "Files" } as SurfaceInstance;
  afterEach(() => {
    clearRelocatedTextEditSnapshot(files.id);
    clearSurfaceSuspended(files.id);
  });

  it("the unsaved text of the open edit and kept drafts travel; the destination keeps them as drafts", () => {
    saveRelocatedTextEditSnapshot(files.id, {
      editingPath: "/repo/notes.md",
      binding: { writer: "workspace", path: "/repo/notes.md", baseContents: "old" },
      draft: "old plus new words",
      confirmingSave: false,
      error: null,
      keptDrafts: [{ id: "k1", path: "/repo/a.md", name: "a.md", text: "kept", pending: false }],
    });
    expect(unsavedFileEdits(files.id).map((edit) => edit.text)).toEqual(["old plus new words", "kept"]);
    const state = exportTabState(files);
    expect(state["file-edits"]).toBeDefined();

    // The destination window: nothing held yet for this tab.
    clearRelocatedTextEditSnapshot(files.id);
    importTabState(files, JSON.parse(JSON.stringify(state)));
    const arrived = peekRelocatedTextEditSnapshot(files.id)!;
    expect(arrived.binding).toBeNull();
    expect(arrived.keptDrafts.map((draft) => [draft.path, draft.text])).toEqual([
      ["/repo/notes.md", "old plus new words"],
      ["/repo/a.md", "kept"],
    ]);
    expect(isSurfacePreserving(files.id)).toBe(true);
  });

  it("an unchanged edit carries nothing", () => {
    saveRelocatedTextEditSnapshot(files.id, {
      editingPath: "/repo/notes.md",
      binding: { writer: "workspace", path: "/repo/notes.md", baseContents: "same" },
      draft: "same",
      confirmingSave: false,
      error: null,
      keptDrafts: [],
    });
    expect(exportTabState(files)["file-edits"]).toBeUndefined();
  });
});

describe("state for a carrier that registers after the tab arrived", () => {
  it("waits and goes to the carrier when it registers (a plugin activating in a new window)", async () => {
    const { registerTabStateCarrier, resetPendingTabStateForTests } = await import(
      "@/stores/workbench/windows/tabStateCarriers"
    );
    resetPendingTabStateForTests();
    const surface = { id: "surface-late", kind: "extension", title: "Late" } as SurfaceInstance;
    importTabState(surface, { "late-carrier": { text: "kept" } });
    const imported: unknown[] = [];
    const off = registerTabStateCarrier({
      id: "late-carrier",
      export: () => undefined,
      import: (s, value) => imported.push([s.id, value]),
      release: () => undefined,
    });
    expect(imported).toEqual([["surface-late", { text: "kept" }]]);
    off();
  });
});
