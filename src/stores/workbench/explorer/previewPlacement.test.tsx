// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import type { WorkspaceFileReadResult } from "@/lib/types";
import type { ExplorerPort, LayoutPort } from "@/ports";
import type { WorkspaceFileEditSaveResult } from "@/runtime/types/workspace";
import type { JsonObject } from "@/ui/workbench/contracts";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { createSurfaceStateStore } from "@/stores/workbench/engine/surfaceStateSlice";
import { LayoutStoreProvider, setActiveViewSlotLocks, useLayoutPort } from "@/stores/workbench/layout";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { setRailShellNarrowForTests } from "@/stores/workbench/railShell";
import { usePaneActivationEvents } from "@/ui/workbench/routing/paneActivation";
import { openFileInApp } from "@/ui/features/references/chips/referenceSource";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { filesSurfaceState } from "@/ui/features/files/filesSurfaceState";
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
import { RailStripSeat } from "@/ui/workbench/frame/SurfaceFrameRailSeat";
import {
  findLeaf,
  findSurfaceRegion,
  registerPaneContribution,
  surfaceIdsInTree,
  type SurfaceInstance,
} from "@/ui/workbench/protocol";
import { FileViewer } from "@/ui/features/explorer/FileViewer";
import { PreviewPlacementMenu } from "@/ui/features/explorer/PreviewPlacementMenu";
import {
  registerFileEditor,
  resetFileEditorsForTest,
  type SeatedFileEditorProps,
} from "@/ui/features/explorer/fileEditorRegistry";
import {
  PREVIEW_PLACEMENT_STORAGE_KEY,
  applyPreviewPlacementToLayout,
  currentFilesPlacement,
  findFilesSurfaceId,
  getPreviewPlacement,
  isFilesDockedLeft,
  isFilesDockedRight,
  isFilesFloating,
  isSurfaceRelocating,
  markSurfaceSuspended,
  peekRelocatedTextEditSnapshot,
  registerInFlightTextSave,
  resetPreviewPlacementForTest,
  resolveActiveChatSide,
  resolvePreviewSide,
  saveRelocatedTextEditSnapshot,
  setPreviewPlacement,
  settleInFlightTextSave,
  usePreviewPlacement,
} from "./previewPlacement";

const { mockExplorerPort } = vi.hoisted(() => ({
  mockExplorerPort: {
    useCurrentSessionId: () => "session-1",
    getUserHomePath: vi.fn(async () => "/home/user"),
    readFile: vi.fn(),
    readWorkspaceTree: vi.fn(async (path: string) => ({
      path,
      root: {
        name: "repo",
        path,
        is_dir: true,
        children: [],
      },
      updated_at: 0,
    })),
    beginWorkspaceFileEdit: vi.fn(),
    saveWorkspaceFileEdit: vi.fn(),
    beginBinaryWorkspaceFileEdit: vi.fn(),
    saveBinaryWorkspaceFileEdit: vi.fn(),
    discardBinaryWorkspaceFileEdit: vi.fn(),
    probeNativeFileManager: vi.fn(async () => "absent" as const),
    listFileVersions: vi.fn(),
    readFileVersion: vi.fn(),
    prepareFileRestore: vi.fn(),
    applyFileRestore: vi.fn(),
  } satisfies ExplorerPort,
}));

vi.mock("@/ports", () => ({
  useExplorerPort: () => mockExplorerPort,
}));

vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldControl: () => ({
    invoke: vi.fn(async () => ({})),
    refresh: vi.fn(async () => null),
  }),
  useScaffoldState: () => ({
    state: { files: {}, working_dir: "/repo", active_directory: null },
    status: "ready",
  }),
}));

vi.mock("@/stores/session/sessions", () => ({
  useActiveChatSessionId: () => null,
  useSessionStore: () => ({
    toolCalls: [],
  }),
}));

vi.mock("@/runtime", async (importActual) => {
  const actual = await importActual<typeof import("@/runtime")>();
  return {
    ...actual,
    useLensRuntime: () => ({}),
    useLensRuntimeOptional: () => null,
  };
});

vi.mock("@/ui/features/explorer/PdfFileViewer", () => ({ PdfFileViewer: () => null }));

import { useExplorerSurfaceState } from "./useExplorerSurfaceState";

function deckFile(path = "/decks/q4-launch.pptx"): WorkspaceFileReadResult {
  return {
    binary: true,
    contents: "",
    lines: 0,
    path,
    size_bytes: 1_200_000,
    tokens: 0,
    ...({ [["trunca", "ted"].join("")]: false } as object),
  } as WorkspaceFileReadResult;
}

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as typeof ResizeObserver;
  }
});

beforeEach(() => {
  resetPreviewPlacementForTest();
  resetFileEditorsForTest();
  vi.clearAllMocks();
});

afterEach(() => {
  setActiveViewSlotLocks({});
  cleanup();
  resetPreviewPlacementForTest();
  resetFileEditorsForTest();
});

describe("previewPlacement (Auto / Left / Right / Pinned)", () => {
  it("does not reconcile a different session's same-path draft on late save settlement", () => {
    const id = "files-rebound-while-saving";
    const path = "/repo/shared.md";
    const sessionA = {
      editingPath: path,
      binding: { owner: "visit-a" },
      contents: "Save from A",
      actionId: "action-a",
      owner: "visit-a",
      sessionId: "session-a",
      keepEditing: false,
      settled: false,
      listeners: new Set<() => void>(),
    };
    registerInFlightTextSave(id, sessionA);
    markSurfaceSuspended(id);
    const sessionB = {
      editingPath: path,
      binding: { owner: "visit-b" },
      draft: "Unsaved text from B",
      actionId: "action-b",
      sessionId: "session-b",
      confirmingSave: false,
      error: null,
      keptDrafts: [],
    };
    saveRelocatedTextEditSnapshot(id, sessionB);
    settleInFlightTextSave(id, sessionA, { outcome: "saved" });
    expect(peekRelocatedTextEditSnapshot(id)).toEqual(sessionB);
  });

  it("persists placement mode in localStorage and resolves Auto opposite the active chat", () => {
    expect(getPreviewPlacement()).toBe("auto");
    expect(resolvePreviewSide("auto", "left")).toBe("right");
    expect(resolvePreviewSide("auto", "right")).toBe("left");
    expect(resolvePreviewSide("left", "left")).toBe("left");
    expect(resolvePreviewSide("right", "right")).toBe("right");
    expect(resolvePreviewSide("pinned", "left")).toBe("pinned");

    setPreviewPlacement("pinned");
    expect(window.localStorage.getItem(PREVIEW_PLACEMENT_STORAGE_KEY)).toBe("pinned");
    expect(getPreviewPlacement()).toBe("pinned");

    setPreviewPlacement("left");
    expect(window.localStorage.getItem(PREVIEW_PLACEMENT_STORAGE_KEY)).toBe("left");
  });

  it("docks Files left of chat in main, back to right, and auto-flips opposite active chat side without touching left rail", () => {
    let latestPort!: LayoutPort;
    function Probe() {
      latestPort = useLayoutPort();
      return null;
    }
    render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <Probe />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );

    let filesId = "";
    act(() => {
      filesId = latestPort.openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
        closePolicy: "close-leaf",
      });
    });

    // Chat starts in main ("left") -> Auto resolves to "right".
    expect(resolveActiveChatSide(latestPort.state)).toBe("left");
    expect(isFilesDockedRight(latestPort.state, filesId)).toBe(true);
    const leftRegionBefore = latestPort.state.regions.left;

    // Dock Left -> horizontal row split in main with Files on LEFT (children[0]) and Chat on RIGHT (children[1]).
    act(() => {
      applyPreviewPlacementToLayout(latestPort, filesId, "left");
    });
    expect(isFilesDockedLeft(latestPort.state, filesId)).toBe(true);
    expect(latestPort.state.regions.right.mode).toBe("closed");
    const mainTree = latestPort.state.regions.main.tree!;
    expect(mainTree.type).toBe("split");
    if (mainTree.type === "split") {
      expect(mainTree.direction).toBe("row");
      expect(findLeaf(mainTree.children[0], filesId)).not.toBeNull();
      const rightChildChat = surfaceIdsInTree(mainTree.children[1]).some(
        (id) => latestPort.state.surfaces[id]?.kind === "chat",
      );
      expect(rightChildChat).toBe(true);
    }
    // Left rail is completely untouched.
    expect(latestPort.state.regions.left).toEqual(leftRegionBefore);

    // Dock Right -> returns Files to right region and collapses main split.
    act(() => {
      applyPreviewPlacementToLayout(latestPort, filesId, "right");
    });
    expect(isFilesDockedRight(latestPort.state, filesId)).toBe(true);
    expect(latestPort.state.regions.main.tree?.type).toBe("leaf");

    // Open a chat in the right panel and focus it -> activeChatSide becomes "right" -> Auto docks Files to "left" (main)!
    let sideChatId = "";
    act(() => {
      sideChatId = latestPort.openSurface({
        kind: "chat",
        title: "Side chat",
        sessionId: "side-chat-1",
        regionAffinity: "right",
        closePolicy: "close-leaf",
      });
      latestPort.focusSurface(sideChatId);
    });
    expect(resolveActiveChatSide(latestPort.state)).toBe("right");
    act(() => {
      applyPreviewPlacementToLayout(latestPort, filesId, "auto");
    });
    expect(findSurfaceRegion(latestPort.state, filesId)).toBe("main");
  });

  it("shields Pinned Files preview from session switches in useExplorerSurfaceState and cleanTransientRegions in LayoutStore", async () => {
    const deck = deckFile();
    mockExplorerPort.readFile.mockResolvedValue(deck);

    const store = createSurfaceStateStore();
    const surfaceId = "files-pinned-1";
    store.getState().reconcile(
      {
        schemaVersion: 2,
        activeRegionId: "right",
        activeSurfaceId: surfaceId,
        floating: [],
        maximized: null,
        surfaces: {
          [surfaceId]: {
            id: surfaceId,
            kind: "files",
            title: "Files",
            closePolicy: "close-leaf",
            regionAffinity: "right",
          },
        },
        regions: {
          left: { id: "left", mode: "closed", capabilities: { close: true, collapse: true, resize: true, tile: false }, tree: null, activeSurfaceId: null, size: 0.18 },
          main: { id: "main", mode: "open", capabilities: { close: false, collapse: false, resize: false, tile: true }, tree: null, activeSurfaceId: null, size: 1 },
          right: { id: "right", mode: "open", capabilities: { close: true, collapse: true, resize: true, tile: true }, tree: { id: "l1", type: "leaf", surfaceId }, activeSurfaceId: surfaceId, size: 0.3 },
          bottom: { id: "bottom", mode: "closed", capabilities: { close: true, collapse: true, resize: true, tile: true }, tree: null, activeSurfaceId: null, size: 0.3 },
        },
      },
      () => filesSurfaceState,
    );
    const contract = {
      get snapshot() {
        return store.getState().records[surfaceId]!.snapshot;
      },
      patch: (partial: JsonObject) =>
        store.getState().patch(surfaceId, partial),
      reset: () => store.getState().reset(surfaceId),
    };

    const { result, rerender } = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        useExplorerSurfaceState({
          associations: [{ type: "scaffold", direction: "bidirectional", role: "context", scaffoldKey: "file_manager", sessionId }],
          instanceState: contract,
          surfaceId,
        }),
      { initialProps: { sessionId: "chat-intern" } },
    );

    await act(async () => {
      await result.current.selectOpenFile(deck.path);
    });
    expect(result.current.activeFile?.path).toBe(deck.path);
    expect(result.current.openPaths).toContain(deck.path);
    const pinnedVisitId = result.current.editOwner;

    // Pin preview, then switch chat session from chat-coordinator -> chat-nel!
    act(() => {
      setPreviewPlacement("pinned");
    });
    rerender({ sessionId: "chat-nel" });

    // Pinned preview MUST preserve activeFile, openPaths, and visitId!
    expect(result.current.activeFile?.path).toBe(deck.path);
    expect(result.current.openPaths).toContain(deck.path);
    expect(result.current.editOwner).toBe(pinnedVisitId);

    // Also verify cleanTransientRegions preserves pinned Files in right region!
    let port!: LayoutPort;
    function Probe() {
      port = useLayoutPort();
      return null;
    }
    render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <Probe />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );
    let pinnedFilesId = "";
    act(() => {
      pinnedFilesId = port.openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
        closePolicy: "close-leaf",
      });
    });
    act(() => {
      port.cleanTransientRegions();
    });
    expect(port.state.regions.right.mode).toBe("open");
    expect(findSurfaceRegion(port.state, pinnedFilesId)).toBe("right");
  });

  it.each([
    "preview placement",
    "floating return",
    "floating return then close hidden",
    "floating return text",
    "floating return text confirm save",
  ] as const)(
    "preserves the live dirty edit and grant (%s)",
    async (mode) => {
    const isTextMode =
      mode === "floating return text" || mode === "floating return text confirm save";
    const deck = isTextMode
      ? { ...deckFile("/repo/notes.md"), binary: false, contents: "# Existing", lines: 1 }
      : deckFile();
    const onBeginBinaryFileEdit = vi.fn(async (path: string) => ({
      path,
      editable: true,
      reason: null,
      grant_id: "live-grant-42",
      staged_path: "/tmp/staging/live-grant-42.pptx",
      size_bytes: deck.size_bytes,
      sha256: "sha-live-42",
    }));
    const onSaveBinaryFileEdit = vi.fn(
      async (): Promise<WorkspaceFileEditSaveResult> => ({
        status: "saved",
        refusal: null,
        message: null,
        path: deck.path,
        written: true,
        replayed: false,
        size_bytes: deck.size_bytes,
      }),
    );
    const onDiscardBinaryFileEdit = vi.fn(async (grantId: string) => ({
      discarded: true,
      grant_id: grantId,
      reason: null,
    }));
    const onSaveText = vi.fn(async () => deck);

    function StatefulSlidesEditor(props: SeatedFileEditorProps) {
      useEffect(() => {
        props.onEditCapabilityChange({ editable: true, disabledReason: null });
      }, [props.onEditCapabilityChange]);
      return (
        <div
          data-testid="relocatable-slides"
          data-mode={props.mode}
          data-grant={props.binarySession?.grantId ?? ""}
          data-staged={props.binarySession?.stagedPath ?? ""}
          data-dirty={props.dirty ? "true" : "false"}
        >
          <button type="button" onClick={() => props.onDirtyChange(true, 3)}>
            Apply 3 edits
          </button>
        </div>
      );
    }

    registerFileEditor({
      id: "lens.slides:slides",
      pluginId: "lens.slides",
      title: "Slides",
      extensions: [".pptx"],
      binaryCapable: true,
      maxEditBytes: 50 * 1024 * 1024,
      Component: StatefulSlidesEditor,
    });

    function FilesHarness({ surface }: { surface: SurfaceInstance }) {
      const placement = usePreviewPlacement(surface.id);
      return (
        <FileViewer
          surfaceId={surface.id}
          file={deck}
          openPaths={[deck.path]}
          activePath={deck.path}
          loading={false}
          error={null}
          treeOpen={false}
          onToggleTree={vi.fn()}
          onSelectFile={vi.fn()}
          onCloseFile={vi.fn()}
          canEditFile
          fileVisit={1}
          fileEditOwner="visit-relocate"
          onOpenFileEdit={async (file) => ({
            writer: "workspace",
            path: file.path,
            grantId: "text-review",
            baseContents: file.contents,
          })}
          onSaveFile={onSaveText}
          onBeginBinaryFileEdit={onBeginBinaryFileEdit}
          onSaveBinaryFileEdit={onSaveBinaryFileEdit}
          onDiscardBinaryFileEdit={onDiscardBinaryFileEdit}
          previewPlacement={placement.mode}
          activeChatSide={placement.activeChatSide}
          resolvedPreviewSide={placement.resolvedSide}
          onSelectPreviewPlacement={placement.selectPlacement}
        />
      );
    }

    let port!: LayoutPort;
    function WorkbenchHarness() {
      port = useLayoutPort();
      return (
        <>
          <TiledLayout
            port={port}
            renderSurface={(surface) =>
              surface.kind === "files" ? (
                <FilesHarness surface={surface} />
              ) : (
                <div data-testid="chat-pane">{surface.title}</div>
              )
            }
          />
          {/* As the app header does: a lone rail pane's row sits in the tab strip. */}
          <RailStripSeat port={port} />
        </>
      );
    }

    render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <WorkbenchHarness />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );

    let filesId = "";
    let floatingId = "";
    let otherLeafId = "";
    const testFloatingReturn = mode !== "preview placement";
    act(() => {
      const contextId = testFloatingReturn
        ? port.openSurface({ kind: "context", title: "Context", regionAffinity: "right", placement: "tab" })
        : "";
      filesId = port.openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
        ...(testFloatingReturn ? { placement: "tab" as const } : {}),
        closePolicy: "close-leaf",
      });
      if (testFloatingReturn) {
        otherLeafId = port.openSurface({ kind: "logs", title: "Logs", regionAffinity: "right" });
        port.floatSurface(contextId);
        floatingId = port.getState!().floating.find((overlay) => overlay.ref.surfaceId === contextId)!.id;
        port.focusSurface(filesId);
      }
    });

    if (isTextMode) {
      Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
      fireEvent.click(await screen.findByRole("button", { name: "Edit file" }));
      const dom = await waitFor(() => {
        const editor = document.querySelector<HTMLElement>(".cm-editor");
        expect(editor?.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
        return editor!;
      });
      const editor = EditorView.findFromDOM(dom)!;
      act(() =>
        editor.dispatch({
          changes: { from: editor.state.doc.length, insert: " unsaved text" },
          userEvent: "input",
        }),
      );
      if (mode === "floating return text confirm save") {
        fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
        expect(screen.getByRole("button", { name: "Save file" })).toBeTruthy();
      }
      act(() => port.focusSurface(otherLeafId));
      expect(dom.textContent).toContain("unsaved text");
      act(() => port.dockFloatingSurface(floatingId, "right"));
      act(() => port.focusSurface(filesId));
      if (mode === "floating return text confirm save") {
        const restoredConfirmation = screen.queryByRole("button", { name: "Save file" });
        if (restoredConfirmation) {
          fireEvent.click(restoredConfirmation);
        } else {
          fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
          fireEvent.click(screen.getByRole("button", { name: "Save file" }));
        }
        await waitFor(() => expect(onSaveText).toHaveBeenCalledTimes(1));
        return;
      }
      await waitFor(() => {
        expect(document.querySelector(".cm-content")?.textContent ?? "(editor unmounted)").toContain(
          "unsaved text",
        );
      });
      return;
    }

    // Enter Edit mode and make 3 unsaved edits while docked on Right (Auto).
    const editBtn = await screen.findByRole("button", { name: "Edit file" });
    fireEvent.click(editBtn);
    await waitFor(() =>
      expect(screen.getByTestId("relocatable-slides").getAttribute("data-mode")).toBe("edit"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply 3 edits" }));
    expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();

    if (testFloatingReturn) {
      act(() => port.focusSurface(otherLeafId));
      expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();
      expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
      act(() => port.dockFloatingSurface(floatingId, "right"));
      expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
      if (mode === "floating return then close hidden") {
        act(() => port.closeSurface(filesId));
        expect(onDiscardBinaryFileEdit).toHaveBeenCalledTimes(1);
        expect(onDiscardBinaryFileEdit).toHaveBeenCalledWith("live-grant-42", expect.any(String));
        return;
      }
      act(() => port.focusSurface(filesId));
      expect(screen.getByTestId("relocatable-slides").getAttribute("data-grant")).toBe("live-grant-42");
      expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();
      return;
    }

    // Flip placement: Auto (Right) -> Left (forces unmount in right + remount in main split!)
    act(() => {
      setPreviewPlacement("left");
      applyPreviewPlacementToLayout(port, filesId, "left");
    });

    await waitFor(() => expect(isFilesDockedLeft(port.state, filesId)).toBe(true));
    expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
    expect(screen.getByTestId("relocatable-slides").getAttribute("data-mode")).toBe("edit");
    expect(screen.getByTestId("relocatable-slides").getAttribute("data-grant")).toBe("live-grant-42");
    expect(screen.getByTestId("relocatable-slides").getAttribute("data-staged")).toBe(
      "/tmp/staging/live-grant-42.pptx",
    );
    expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();

    // Flip placement: Left -> Right (forces unmount in main + remount in right!)
    act(() => {
      setPreviewPlacement("right");
      applyPreviewPlacementToLayout(port, filesId, "right");
    });

    await waitFor(() => expect(isFilesDockedRight(port.state, filesId)).toBe(true));
    expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
    expect(screen.getByTestId("relocatable-slides").getAttribute("data-grant")).toBe("live-grant-42");
    expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();

    // Flip placement: Right -> Pinned (shows .lens-file-tab-pinned-badge and preserves edits!)
    act(() => {
      setPreviewPlacement("pinned");
      applyPreviewPlacementToLayout(port, filesId, "pinned");
    });

    await waitFor(() =>
      expect(document.querySelector(".lens-file-tab-pinned-badge")?.textContent).toBe("Pinned"),
    );
    expect(screen.getByTestId("relocatable-slides").getAttribute("data-grant")).toBe("live-grant-42");
    expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();

    // Confirm save AFTER all placement flips -> commits the exact original grant!
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save file" }));
    await waitFor(() => expect(onSaveBinaryFileEdit).toHaveBeenCalledTimes(1));
    expect(onSaveBinaryFileEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        grantId: "live-grant-42",
        stagedPath: "/tmp/staging/live-grant-42.pptx",
      }),
    );
  });

  it.each([
    "preview placement",
    "narrow resize text",
    "narrow dismiss reopen text",
    "pair",
    "pair-text",
    "pair-text-confirm-save",
    "pair-source",
    "swap",
    "swap-out",
    "swap-out-text",
    "unpair-companion",
    "unpair-companion-text",
    "unpair-partner",
    "unpair-partner-text",
    "close-suspended-discards",
  ] as const)("preserves the live dirty edit and grant during %s", async (operation) => {
    const isTextOp =
      operation === "narrow resize text" ||
      operation === "narrow dismiss reopen text" ||
      operation === "pair-text" ||
      operation === "pair-text-confirm-save" ||
      operation === "swap-out-text" ||
      operation === "unpair-companion-text" ||
      operation === "unpair-partner-text";
    const deck = isTextOp
      ? { ...deckFile("/repo/notes.md"), binary: false, contents: "# Existing", lines: 1 }
      : deckFile();
    const onBeginBinaryFileEdit = vi.fn(async (path: string) => ({
      path,
      editable: true,
      reason: null,
      grant_id: "live-grant-42",
      staged_path: "/tmp/staging/live-grant-42.pptx",
      size_bytes: deck.size_bytes,
      sha256: "sha-live-42",
    }));
    const onSaveBinaryFileEdit = vi.fn(
      async (): Promise<WorkspaceFileEditSaveResult> => ({
        status: "saved",
        refusal: null,
        message: null,
        path: deck.path,
        written: true,
        replayed: false,
        size_bytes: deck.size_bytes,
      }),
    );
    const onDiscardBinaryFileEdit = vi.fn(async (grantId: string) => ({
      discarded: true,
      grant_id: grantId,
      reason: null,
    }));
    const onSaveText = vi.fn(async () => deck);

    function StatefulSlidesEditor(props: SeatedFileEditorProps) {
      useEffect(() => {
        props.onEditCapabilityChange({ editable: true, disabledReason: null });
      }, [props.onEditCapabilityChange]);
      return (
        <div
          data-testid="relocatable-slides"
          data-mode={props.mode}
          data-grant={props.binarySession?.grantId ?? ""}
          data-staged={props.binarySession?.stagedPath ?? ""}
          data-dirty={props.dirty ? "true" : "false"}
        >
          <button type="button" onClick={() => props.onDirtyChange(true, 3)}>
            Apply 3 edits
          </button>
        </div>
      );
    }

    registerFileEditor({
      id: "lens.slides:slides",
      pluginId: "lens.slides",
      title: "Slides",
      extensions: [".pptx"],
      binaryCapable: true,
      maxEditBytes: 50 * 1024 * 1024,
      Component: StatefulSlidesEditor,
    });

    function FilesHarness({ surface }: { surface: SurfaceInstance }) {
      const placement = usePreviewPlacement(surface.id);
      return (
        <FileViewer
          surfaceId={surface.id}
          file={deck}
          openPaths={[deck.path]}
          activePath={deck.path}
          loading={false}
          error={null}
          treeOpen={false}
          onToggleTree={vi.fn()}
          onSelectFile={vi.fn()}
          onCloseFile={vi.fn()}
          canEditFile
          fileVisit={1}
          fileEditOwner="visit-relocate"
          onOpenFileEdit={async (file) => ({
            writer: "workspace",
            path: file.path,
            grantId: "text-review",
            baseContents: file.contents,
          })}
          onSaveFile={onSaveText}
          onBeginBinaryFileEdit={onBeginBinaryFileEdit}
          onSaveBinaryFileEdit={onSaveBinaryFileEdit}
          onDiscardBinaryFileEdit={onDiscardBinaryFileEdit}
          previewPlacement={placement.mode}
          activeChatSide={placement.activeChatSide}
          resolvedPreviewSide={placement.resolvedSide}
          onSelectPreviewPlacement={placement.selectPlacement}
        />
      );
    }

    let port!: LayoutPort;
    function WorkbenchHarness() {
      port = useLayoutPort();
      return (
        <>
          <TiledLayout
            port={port}
            renderSurface={(surface) =>
              surface.kind === "files" ? (
                <FilesHarness surface={surface} />
              ) : (
                <div data-testid="chat-pane">{surface.title}</div>
              )
            }
          />
          {/* As the app header does: a lone rail pane's row sits in the tab strip. */}
          <RailStripSeat port={port} />
        </>
      );
    }

    render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <WorkbenchHarness />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );

    let filesId = "";
    let contextId = "";
    let logsId = "";
    let splitId = "";
    act(() => {
      if (operation !== "preview placement") {
        contextId = port.openSurface({ kind: "context", title: "Context", regionAffinity: "right", placement: "tab" });
        if (operation === "swap") {
          logsId = port.openSurface({ kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" });
          port.pairSurface!(contextId, logsId, "row");
          splitId = port.getState!().regions.right.tree!.id;
          port.focusSurface(contextId);
        } else if (
          operation === "swap-out" ||
          operation === "swap-out-text" ||
          operation === "close-suspended-discards"
        ) {
          logsId = port.openSurface({ kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" });
        }
      }
      filesId = port.openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
        ...(operation !== "preview placement" ? { placement: "tab" as const } : {}),
        closePolicy: "close-leaf",
      });
      if (
        operation === "swap-out" ||
        operation === "swap-out-text" ||
        operation === "unpair-companion" ||
        operation === "unpair-companion-text" ||
        operation === "close-suspended-discards"
      ) {
        port.pairSurface!(contextId, filesId, "row");
        splitId = port.getState!().regions.right.tree!.id;
      } else if (operation === "unpair-partner" || operation === "unpair-partner-text") {
        port.pairSurface!(filesId, contextId, "row");
        splitId = port.getState!().regions.right.tree!.id;
      }
    });

    if (isTextOp) {
      Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
      fireEvent.click(await screen.findByRole("button", { name: "Edit file" }));
      const dom = await waitFor(() => {
        const editor = document.querySelector<HTMLElement>(".cm-editor");
        expect(editor?.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
        return editor!;
      });
      const editor = EditorView.findFromDOM(dom)!;
      act(() =>
        editor.dispatch({
          changes: { from: editor.state.doc.length, insert: " unsaved text" },
          userEvent: "input",
        }),
      );
      expect(dom.textContent).toContain("unsaved text");

      if (operation === "narrow resize text") {
        try {
          act(() => setRailShellNarrowForTests(true));
          expect(port.getState!().regions.right.mode).toBe("open");
          act(() => setRailShellNarrowForTests(false));
        } finally {
          act(() => setRailShellNarrowForTests(false));
        }
      } else if (operation === "narrow dismiss reopen text") {
        try {
          act(() => setRailShellNarrowForTests(true));
          // Reveal the stepped-aside rail with an explicit open of the same
          // pane, dismiss it with Escape, reveal it again, then widen.
          act(() => { port.openSurface({ kind: "files", title: "Files", regionAffinity: "right", placement: "tab", surfaceId: filesId }); });
          expect(document.querySelector('.lens-tiled-side[data-narrow-overlay="true"]')).not.toBeNull();
          fireEvent.keyDown(window, { key: "Escape" });
          expect(document.querySelector('.lens-tiled-side[data-narrow-stashed="true"]')).not.toBeNull();
          expect(dom.isConnected).toBe(true);
          act(() => { port.openSurface({ kind: "files", title: "Files", regionAffinity: "right", placement: "tab", surfaceId: filesId }); });
          expect(document.querySelector('.lens-tiled-side[data-narrow-overlay="true"]')).not.toBeNull();
          act(() => setRailShellNarrowForTests(false));
        } finally {
          act(() => setRailShellNarrowForTests(false));
        }
      } else if (operation === "pair-text-confirm-save") {
        fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
        expect(screen.getByRole("button", { name: "Save file" })).toBeTruthy();
        act(() => port.pairSurface!(contextId, filesId, "row"));
        const restoredConfirmation = screen.queryByRole("button", { name: "Save file" });
        if (restoredConfirmation) {
          fireEvent.click(restoredConfirmation);
        } else {
          fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
          fireEvent.click(screen.getByRole("button", { name: "Save file" }));
        }
        await waitFor(() => expect(onSaveText).toHaveBeenCalledTimes(1));
        return;
      } else if (operation === "pair-text") {
        act(() => port.pairSurface!(contextId, filesId, "row"));
      } else if (operation === "swap-out-text") {
        act(() => port.swapSplitCompanion!(splitId, logsId));
        act(() => port.focusSurface(filesId));
      } else if (operation === "unpair-companion-text") {
        // B-083: unpairing companion keeps primary (contextId) selected; reselecting filesId restores the dirty draft.
        act(() => port.unpairSurface!(filesId));
        expect(port.getState!().regions.right.activeSurfaceId).toBe(contextId);
        act(() => port.focusSurface(filesId));
      } else if (operation === "unpair-partner-text") {
        // B-083: unpairing companion keeps primary (filesId) selected immediately.
        act(() => port.unpairSurface!(contextId));
        expect(port.getState!().regions.right.activeSurfaceId).toBe(filesId);
      }

      await waitFor(() => {
        expect(document.querySelector(".cm-content")?.textContent ?? "(editor unmounted)").toContain(
          "unsaved text",
        );
      });
      return;
    }

    // Enter Edit mode and make 3 unsaved edits while docked on Right (Auto).
    const editBtn = await screen.findByRole("button", { name: "Edit file" });
    fireEvent.click(editBtn);
    await waitFor(() =>
      expect(screen.getByTestId("relocatable-slides").getAttribute("data-mode")).toBe("edit"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply 3 edits" }));
    expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();

    if (operation === "pair" || operation === "swap") {
      act(() => {
        if (operation === "pair") port.pairSurface!(contextId, filesId, "row");
        else port.swapSplitCompanion!(splitId, filesId);
      });
      const tree = port.getState!().regions.right.tree;
      expect(tree?.type === "split" && tree.children[1].type === "leaf" && tree.children[1].surfaceId).toBe(filesId);
      expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
      expect(screen.getByTestId("relocatable-slides").getAttribute("data-grant")).toBe("live-grant-42");
      expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();
      return;
    }

    if (operation === "pair-source") {
      act(() => {
        port.pairSurface!(filesId, contextId, "row");
      });
      const tree = port.getState!().regions.right.tree;
      expect(tree?.type === "split" && tree.children[0].type === "leaf" && tree.children[0].surfaceId).toBe(filesId);
      expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
      expect(screen.getByTestId("relocatable-slides").getAttribute("data-grant")).toBe("live-grant-42");
      expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();
      return;
    }

    if (operation === "swap-out") {
      act(() => {
        port.swapSplitCompanion!(splitId, logsId);
      });
      expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
      act(() => {
        port.focusSurface(filesId);
      });
      expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
      expect(screen.getByTestId("relocatable-slides").getAttribute("data-grant")).toBe("live-grant-42");
      expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();
      return;
    }

    if (operation === "unpair-companion") {
      // B-083: unpairing companion keeps primary (contextId) selected while suspending filesId in tabs.
      act(() => {
        port.unpairSurface!(filesId);
      });
      expect(port.getState!().regions.right.tree?.type).toBe("leaf");
      expect(port.getState!().regions.right.activeSurfaceId).toBe(contextId);
      expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
      act(() => {
        port.focusSurface(filesId);
      });
      expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
      expect(screen.getByTestId("relocatable-slides").getAttribute("data-grant")).toBe("live-grant-42");
      expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();
      return;
    }

    if (operation === "unpair-partner") {
      // B-083: unpairing companion keeps primary (filesId) selected immediately.
      act(() => {
        port.unpairSurface!(contextId);
      });
      expect(port.getState!().regions.right.tree?.type).toBe("leaf");
      expect(port.getState!().regions.right.activeSurfaceId).toBe(filesId);
      expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
      expect(screen.getByTestId("relocatable-slides").getAttribute("data-grant")).toBe("live-grant-42");
      expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();
      return;
    }

    if (operation === "close-suspended-discards") {
      // Swap Files into background tabs (suspended), then close it without remounting:
      // must cleanly discard the held binary staging grant so zero staging files leak.
      act(() => {
        port.swapSplitCompanion!(splitId, logsId);
      });
      expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
      act(() => {
        port.closeSurface(filesId);
      });
      expect(onDiscardBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(onDiscardBinaryFileEdit).toHaveBeenCalledWith("live-grant-42", expect.any(String));
      return;
    }

    // Flip placement: Auto (Right) -> Left (forces unmount in right + remount in main split!)
    act(() => {
      setPreviewPlacement("left");
      applyPreviewPlacementToLayout(port, filesId, "left");
    });

    await waitFor(() => expect(isFilesDockedLeft(port.state, filesId)).toBe(true));
    expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
    expect(screen.getByTestId("relocatable-slides").getAttribute("data-mode")).toBe("edit");
    expect(screen.getByTestId("relocatable-slides").getAttribute("data-grant")).toBe("live-grant-42");
    expect(screen.getByTestId("relocatable-slides").getAttribute("data-staged")).toBe(
      "/tmp/staging/live-grant-42.pptx",
    );
    expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();

    // Flip placement: Left -> Right (forces unmount in main + remount in right!)
    act(() => {
      setPreviewPlacement("right");
      applyPreviewPlacementToLayout(port, filesId, "right");
    });

    await waitFor(() => expect(isFilesDockedRight(port.state, filesId)).toBe(true));
    expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
    expect(screen.getByTestId("relocatable-slides").getAttribute("data-grant")).toBe("live-grant-42");
    expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();

    // Flip placement: Right -> Pinned (shows .lens-file-tab-pinned-badge and preserves edits!)
    act(() => {
      setPreviewPlacement("pinned");
      applyPreviewPlacementToLayout(port, filesId, "pinned");
    });

    await waitFor(() =>
      expect(document.querySelector(".lens-file-tab-pinned-badge")?.textContent).toBe("Pinned"),
    );
    expect(screen.getByTestId("relocatable-slides").getAttribute("data-grant")).toBe("live-grant-42");
    expect(screen.getByText("Unsaved · 3 edits")).toBeTruthy();

    // Confirm save AFTER all placement flips -> commits the exact original grant!
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save file" }));
    await waitFor(() => expect(onSaveBinaryFileEdit).toHaveBeenCalledTimes(1));
    expect(onSaveBinaryFileEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        grantId: "live-grant-42",
        stagedPath: "/tmp/staging/live-grant-42.pptx",
      }),
    );
  });

  it("Files popped out is a real floating window (Floating ▾), docks left/right/center/bottom preserving state, and pops back out", async () => {
    const deck = deckFile("/decks/slice3-flow.pptx");
    mockExplorerPort.readFile.mockResolvedValue(deck);
    registerPaneContribution({
      id: "files",
      title: "Files",
      kind: "native",
      cardinality: 1,
      instanceState: filesSurfaceState,
      Render: () => null,
    });

    function FloatingFilesHarness({ surface }: { surface: SurfaceInstance }) {
      const placement = usePreviewPlacement(surface.id);
      return (
        <FileViewer
          surfaceId={surface.id}
          file={deck}
          openPaths={[deck.path]}
          activePath={deck.path}
          loading={false}
          error={null}
          treeOpen={false}
          onToggleTree={vi.fn()}
          onSelectFile={vi.fn()}
          onCloseFile={vi.fn()}
          previewPlacement={placement.mode}
          activeChatSide={placement.activeChatSide}
          resolvedPreviewSide={placement.resolvedSide}
          livePreviewPlacement={placement.livePlacement}
          onSelectPreviewPlacement={placement.selectPlacement}
        />
      );
    }

    let port!: LayoutPort;
    function WorkbenchHost() {
      port = useLayoutPort();
      usePaneActivationEvents();
      // the main pane draws its own row (no app header seat).
      return (
        <>
          <TiledLayout
            port={port}
            renderSurface={(surface) =>
              surface.kind === "files" ? (
                <FloatingFilesHarness surface={surface} />
              ) : (
                <div data-testid="chat-pane">{surface.title}</div>
              )
            }
          />
          <RailStripSeat port={port} />
        </>
      );
    }

    render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <WindowStoreProvider>
            <LayoutStoreProvider ephemeral>
              <WorkbenchHost />
            </LayoutStoreProvider>
          </WindowStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    // 1. Open file via openFileInApp (right rail), Pop out -> real floating window with ONE SurfaceFrame, 8 resize handles, and Floating ▾ button.
    act(() => {
      openFileInApp(deck.path);
    });
    // A file click opens in the right rail (railfix restores it after story 1 sent it to main); Pop out floats it.
    await waitFor(() => expect(port.state.regions.right.mode).toBe("open"));
    expect(port.state.floating).toHaveLength(0);
    const railFilesId = surfaceIdsInTree(port.state.regions.right.tree).find((id) => port.state.surfaces[id]?.kind === "files")!;
    act(() => port.floatSurface!(railFilesId));
    await waitFor(() => expect(port.state.floating).toHaveLength(1));
    const filesId = port.state.floating[0]!.ref.surfaceId;
    expect(isFilesFloating(port.state, filesId)).toBe(true);
    expect(currentFilesPlacement(port.state, filesId)).toBe("floating");
    expect(document.querySelectorAll(`[data-surface-frame][data-surface-id="${filesId}"]`)).toHaveLength(1);
    const floatingFrame = document.querySelector<HTMLElement>(`[data-floating-overlay][data-surface-id="${filesId}"]`)!;
    expect(floatingFrame.querySelectorAll("[data-floating-resize-handle]")).toHaveLength(8);

    // 2. Auto chat-side switch while floating must NOT yank the floating window back into a rail!
    let sideChatId = "";
    act(() => {
      sideChatId = port.openSurface({
        kind: "chat",
        title: "Side chat",
        sessionId: "side-chat-float-guard",
        regionAffinity: "right",
        closePolicy: "close-leaf",
      });
      port.focusSurface(sideChatId);
    });
    expect(isFilesFloating(port.state, filesId)).toBe(true);
    act(() => {
      port.closeSurface(sideChatId);
    });

    // 3. Dock left via PreviewPlacementMenu -> docks left of chat in main preserving open file.
    act(() => {
      setPreviewPlacement("left");
      applyPreviewPlacementToLayout(port, filesId, "left");
    });
    await waitFor(() => expect(currentFilesPlacement(port.state, filesId)).toBe("left"));
    expect(port.state.floating).toHaveLength(0);
    expect(isFilesDockedLeft(port.state, filesId)).toBe(true);

    // 4. Pop back out via SurfaceFrame Pop out -> returns to floating window!
    const splitRow = document.querySelector<HTMLElement>(`[data-surface-id="${filesId}"] [data-surface-frame-row]`)!;
    const splitMore = splitRow.querySelector<HTMLElement>('button[data-frame-action="more"]')!;
    fireEvent.keyDown(splitMore, { key: "Enter" });
    const frameMenu = await screen.findByRole("menu");
    fireEvent.click(frameMenu.querySelector<HTMLElement>('[data-frame-action="pop-out"]')!);
    await waitFor(() => expect(isFilesFloating(port.state, filesId)).toBe(true));

    // 5. Dock right -> center -> bottom via PreviewPlacementMenu -> float back out via Float window.
    act(() => {
      setPreviewPlacement("right");
      applyPreviewPlacementToLayout(port, filesId, "right");
    });
    await waitFor(() => expect(currentFilesPlacement(port.state, filesId)).toBe("right"));

    act(() => {
      setPreviewPlacement("center");
      applyPreviewPlacementToLayout(port, filesId, "center");
    });
    await waitFor(() => expect(currentFilesPlacement(port.state, filesId)).toBe("center"));

    act(() => {
      setPreviewPlacement("bottom");
      applyPreviewPlacementToLayout(port, filesId, "bottom");
    });
    await waitFor(() => expect(currentFilesPlacement(port.state, filesId)).toBe("bottom"));

    act(() => {
      setPreviewPlacement("floating");
      applyPreviewPlacementToLayout(port, filesId, "floating");
    });
    await waitFor(() => expect(isFilesFloating(port.state, filesId)).toBe(true));

    // 6. Refused dock into locked-closed right rail leaves relocating state clean.
    act(() => {
      setActiveViewSlotLocks({ right: { mode: "locked-closed" } });
      applyPreviewPlacementToLayout(port, filesId, "right");
    });
    expect(isFilesFloating(port.state, filesId)).toBe(true);
    expect(isSurfaceRelocating(filesId)).toBe(false);
  });

  it("SurfaceFrame Dock bottom/center/left and Move to center stay put under default auto mode without yanking back to right", async () => {
    const deck = deckFile("/decks/surface-frame-sync.pptx");
    mockExplorerPort.readFile.mockResolvedValue(deck);
    registerPaneContribution({
      id: "files",
      title: "Files",
      kind: "native",
      cardinality: 1,
      instanceState: filesSurfaceState,
      Render: () => null,
    });

    function FloatingFilesHarness({ surface }: { surface: SurfaceInstance }) {
      const placement = usePreviewPlacement(surface.id);
      return (
        <FileViewer
          surfaceId={surface.id}
          file={deck}
          openPaths={[deck.path]}
          activePath={deck.path}
          loading={false}
          error={null}
          treeOpen={false}
          onToggleTree={vi.fn()}
          onSelectFile={vi.fn()}
          onCloseFile={vi.fn()}
          previewPlacement={placement.mode}
          activeChatSide={placement.activeChatSide}
          resolvedPreviewSide={placement.resolvedSide}
          livePreviewPlacement={placement.livePlacement}
          onSelectPreviewPlacement={placement.selectPlacement}
        />
      );
    }

    let port!: LayoutPort;
    function WorkbenchHost() {
      port = useLayoutPort();
      usePaneActivationEvents();
      // the main pane draws its own row (no app header seat).
      return (
        <>
          <TiledLayout
            port={port}
            renderSurface={(surface) =>
              surface.kind === "files" ? (
                <FloatingFilesHarness surface={surface} />
              ) : (
                <div data-testid="chat-pane">{surface.title}</div>
              )
            }
          />
          <RailStripSeat port={port} />
        </>
      );
    }

    render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <WindowStoreProvider>
            <LayoutStoreProvider ephemeral>
              <WorkbenchHost />
            </LayoutStoreProvider>
          </WindowStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    expect(getPreviewPlacement()).toBe("auto");
    act(() => {
      openFileInApp(deck.path);
    });
    // A file click opens in the right rail (railfix restores it after story 1 sent it to main); Pop out floats it.
    await waitFor(() => expect(port.state.regions.right.mode).toBe("open"));
    expect(port.state.floating).toHaveLength(0);
    const railFilesId = surfaceIdsInTree(port.state.regions.right.tree).find((id) => port.state.surfaces[id]?.kind === "files")!;
    act(() => port.floatSurface!(railFilesId));
    await waitFor(() => expect(port.state.floating).toHaveLength(1));
    const filesId = port.state.floating[0]!.ref.surfaceId;

    const clickFrameMoreAction = async (actionId: string) => {
      // In the rail the row is seated in the tab strip, tagged with the id.
      const row = (document.querySelector<HTMLElement>(
        `[data-surface-id="${filesId}"] [data-surface-frame-row]`,
      ) ?? document.querySelector<HTMLElement>(
        `[data-surface-frame-row][data-surface-id-seated="${filesId}"]`,
      ))!;
      const more = row.querySelector<HTMLElement>('button[data-frame-action="more"]')!;
      fireEvent.keyDown(more, { key: "Enter" });
      const menu = await screen.findByRole("menu");
      fireEvent.click(menu.querySelector<HTMLElement>(`[data-frame-action="${actionId}"]`)!);
    };

    // 1. Dock bottom via SurfaceFrame menu under default "auto" mode.
    await clickFrameMoreAction("dock-bottom");
    await waitFor(() => expect(currentFilesPlacement(port.state, filesId)).toBe("bottom"));
    expect(getPreviewPlacement()).toBe("bottom");

    // 2. Pop out via SurfaceFrame, then Dock center via SurfaceFrame.
    await clickFrameMoreAction("pop-out");
    await waitFor(() => expect(isFilesFloating(port.state, filesId)).toBe(true));
    await clickFrameMoreAction("dock-center");
    await waitFor(() => expect(currentFilesPlacement(port.state, filesId)).toBe("center"));
    expect(getPreviewPlacement()).toBe("center");

    // 3. Pop out, then Dock left via SurfaceFrame.
    await clickFrameMoreAction("pop-out");
    await waitFor(() => expect(isFilesFloating(port.state, filesId)).toBe(true));
    await clickFrameMoreAction("dock-left");
    await waitFor(() => expect(currentFilesPlacement(port.state, filesId)).toBe("left"));
    expect(getPreviewPlacement()).toBe("left");

    // 4. Dock right, reset to "auto", then invoke SurfaceFrame "Move to center" -> stays in center, not yanked back!
    await clickFrameMoreAction("move-to-right");
    await waitFor(() => expect(currentFilesPlacement(port.state, filesId)).toBe("right"));
    act(() => {
      setPreviewPlacement("auto");
    });
    await clickFrameMoreAction("move-to-main");
    await waitFor(() => expect(currentFilesPlacement(port.state, filesId)).toBe("center"));
    expect(getPreviewPlacement()).toBe("center");
  });

  it("clears markSurfaceRelocating immediately on no-remount focus transitions and displaced-overlay closes", () => {
    let port!: LayoutPort;
    function Probe() {
      port = useLayoutPort();
      return null;
    }
    render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <Probe />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );

    // (a) No-remount focus-only snapSurface / moveSurface on an already-mounted files surface.
    let filesId = "";
    act(() => {
      filesId = port.openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
        closePolicy: "close-leaf",
      });
      port.openSurface({
        kind: "context",
        title: "Context",
        regionAffinity: "right",
        placement: "tab",
      });
    });
    expect(port.state.regions.right.activeSurfaceId).not.toBe(filesId);
    act(() => {
      port.snapSurface(filesId, "right");
    });
    expect(port.state.regions.right.activeSurfaceId).toBe(filesId);
    expect(isSurfaceRelocating(filesId)).toBe(false);

    // (b) Displaced floating files overlay closed via dockFloatingSurface when !spare clears relocating flag.
    act(() => {
      port.closeSurface(filesId);
    });
    const base = port.state;
    const filesSurface: SurfaceInstance = {
      id: "files-displaced",
      kind: "files",
      title: "Files",
      closePolicy: "close-leaf",
      regionAffinity: "right",
      cardinality: 1,
    };
    const rightOccupant: SurfaceInstance = {
      id: "files-right-occ",
      kind: "files",
      title: "Files",
      closePolicy: "locked",
      regionAffinity: "right",
      cardinality: 1,
    };
    const mainOccupant: SurfaceInstance = {
      id: "files-main-occ",
      kind: "files",
      title: "Files",
      closePolicy: "close-leaf",
      regionAffinity: "main",
      cardinality: 1,
    };
    const bottomOccupant: SurfaceInstance = {
      id: "files-bottom-occ",
      kind: "files",
      title: "Files",
      closePolicy: "close-leaf",
      regionAffinity: "bottom",
      cardinality: 1,
    };
    act(() => {
      port.restoreLayout({
        ...base,
        activeRegionId: "right",
        activeSurfaceId: filesSurface.id,
        surfaces: {
          ...base.surfaces,
          [filesSurface.id]: filesSurface,
          [rightOccupant.id]: rightOccupant,
          [mainOccupant.id]: mainOccupant,
          [bottomOccupant.id]: bottomOccupant,
        },
        regions: {
          ...base.regions,
          main: {
            ...base.regions.main,
            tree: {
              id: "split-main",
              type: "split",
              direction: "row",
              children: [
                base.regions.main.tree!,
                { id: "leaf-main-occ", type: "leaf", surfaceId: mainOccupant.id },
              ],
              sizes: [0.5, 0.5],
            },
          },
          right: {
            ...base.regions.right,
            mode: "open",
            tree: { id: "leaf-right-occ", type: "leaf", surfaceId: rightOccupant.id },
            activeSurfaceId: rightOccupant.id,
          },
          bottom: {
            ...base.regions.bottom,
            mode: "open",
            tree: { id: "leaf-bottom-occ", type: "leaf", surfaceId: bottomOccupant.id },
            activeSurfaceId: bottomOccupant.id,
          },
        },
        floating: [
          {
            id: "overlay-displaced",
            ref: { type: "surface", surfaceId: filesSurface.id },
            displacedOnReturn: true,
            returnTo: { region: "right" },
            bounds: { x: 80, y: 80, width: 500, height: 400 },
            state: "normal",
            zIndex: 101,
          },
        ],
      });
    });
    act(() => {
      port.dockFloatingSurface("overlay-displaced", "right");
    });
    expect(port.state.floating).toHaveLength(0);
    expect(port.state.surfaces[filesSurface.id]).toBeUndefined();
    expect(isSurfaceRelocating(filesSurface.id)).toBe(false);
  });

  it("fences non-pinned suspended Files drafts & grants by bound session while letting Pinned survive session switches", async () => {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    const notesFile: WorkspaceFileReadResult = {
      ...deckFile("/repo/notes.md"),
      binary: false,
      contents: "# Session A",
      lines: 1,
    };
    const deck = deckFile("/repo/deck.pptx");
    const onDiscardBinaryFileEdit = vi.fn(async (grantId: string) => ({
      discarded: true,
      grant_id: grantId,
      reason: null,
    }));
    const onBeginBinaryFileEdit = vi.fn(async (path: string) => ({
      path,
      editable: true,
      reason: null,
      grant_id: "sess-a-grant",
      staged_path: "/tmp/staging/sess-a-grant.pptx",
      size_bytes: deck.size_bytes,
      sha256: "sha-sess-a",
    }));

    function MockSlides(props: SeatedFileEditorProps) {
      useEffect(() => {
        props.onEditCapabilityChange({ editable: true, disabledReason: null });
      }, [props.onEditCapabilityChange]);
      return (
        <div
          data-testid="session-fenced-slides"
          data-mode={props.mode}
          data-grant={props.binarySession?.grantId ?? ""}
        >
          <button type="button" onClick={() => props.onDirtyChange(true, 1)}>
            Mark dirty
          </button>
        </div>
      );
    }
    registerFileEditor({
      id: "lens.slides:slides",
      pluginId: "lens.slides",
      title: "Slides",
      extensions: [".pptx"],
      binaryCapable: true,
      maxEditBytes: 50 * 1024 * 1024,
      Component: MockSlides,
    });

    // 1. Non-pinned suspended Markdown editor: switching session A -> B fences & retires the old session's draft.
    const textViewer = (sessionId: string) => (
      <FileViewer
        surfaceId="files-session-fence-md"
        sessionId={sessionId}
        file={notesFile}
        openPaths={[notesFile.path]}
        activePath={notesFile.path}
        loading={false}
        error={null}
        treeOpen={false}
        onToggleTree={vi.fn()}
        onSelectFile={vi.fn()}
        onCloseFile={vi.fn()}
        canEditFile
        fileVisit={1}
        fileEditOwner="visit-sess-a"
        onOpenFileEdit={async (file) => ({
          writer: "workspace",
          path: file.path,
          grantId: "text-sess-a",
          baseContents: file.contents,
        })}
        onSaveFile={async () => notesFile}
      />
    );
    const mdMount = render(textViewer("session-A"));
    fireEvent.click(await screen.findByRole("button", { name: "Edit file" }));
    const dom = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".cm-editor");
      expect(el?.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
      return el!;
    });
    const view = EditorView.findFromDOM(dom)!;
    act(() =>
      view.dispatch({
        changes: { from: view.state.doc.length, insert: " secret draft" },
        userEvent: "input",
      }),
    );
    expect(dom.textContent).toContain("secret draft");

    // Suspend on session-A, then remount on session-B (non-pinned -> writer is fenced,
    // editor is not active, and unsaved text is retained as a Copy/Discard retired draft).
    markSurfaceSuspended("files-session-fence-md");
    mdMount.unmount();
    const mdMountB = render(textViewer("session-B"));
    expect(document.querySelector(".cm-content")?.textContent ?? "").not.toContain("secret draft");
    expect(screen.getByRole("button", { name: "Copy kept text" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Discard kept text" })).toBeTruthy();
    mdMountB.unmount();

    // 2. Pinned suspended binary editor: switching session A -> B explicitly preserves the grant & dirty state.
    setPreviewPlacement("pinned");
    const slidesViewer = (sessionId: string) => (
      <FileViewer
        surfaceId="files-session-fence-pinned"
        sessionId={sessionId}
        file={deck}
        openPaths={[deck.path]}
        activePath={deck.path}
        loading={false}
        error={null}
        treeOpen={false}
        onToggleTree={vi.fn()}
        onSelectFile={vi.fn()}
        onCloseFile={vi.fn()}
        canEditFile
        fileVisit={1}
        fileEditOwner="visit-pinned"
        onBeginBinaryFileEdit={onBeginBinaryFileEdit}
        onSaveBinaryFileEdit={vi.fn()}
        onDiscardBinaryFileEdit={onDiscardBinaryFileEdit}
      />
    );
    const pinnedMount = render(slidesViewer("session-A"));
    fireEvent.click(await screen.findByRole("button", { name: "Edit file" }));
    await waitFor(() =>
      expect(screen.getByTestId("session-fenced-slides").getAttribute("data-mode")).toBe("edit"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Mark dirty" }));
    expect(screen.getByText("Unsaved · 1 edit")).toBeTruthy();

    markSurfaceSuspended("files-session-fence-pinned");
    pinnedMount.unmount();
    const pinnedMountB = render(slidesViewer("session-B"));
    expect(onDiscardBinaryFileEdit).not.toHaveBeenCalled();
    expect(screen.getByTestId("session-fenced-slides").getAttribute("data-grant")).toBe("sess-a-grant");
    expect(screen.getByText("Unsaved · 1 edit")).toBeTruthy();
    pinnedMountB.unmount();
  });

  it("keeps an in-flight Markdown text Save locked across a relayout remount and settles cleanly", async () => {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    const notesFile: WorkspaceFileReadResult = {
      ...deckFile("/repo/inflight.md"),
      binary: false,
      contents: "# Before",
      lines: 1,
    };
    let resolveFirstSave!: (result: WorkspaceFileReadResult) => void;
    let rejectFirstSave!: (err: Error) => void;
    let callCount = 0;
    const onSaveText = vi.fn(
      () =>
        new Promise<WorkspaceFileReadResult>((resolve, reject) => {
          callCount += 1;
          if (callCount === 1) {
            resolveFirstSave = resolve;
            rejectFirstSave = reject;
          } else {
            resolve(notesFile);
          }
        }),
    );

    function FilesHarness({ surface }: { surface: SurfaceInstance }) {
      const placement = usePreviewPlacement(surface.id);
      return (
        <FileViewer
          surfaceId={surface.id}
          file={notesFile}
          openPaths={[notesFile.path]}
          activePath={notesFile.path}
          loading={false}
          error={null}
          treeOpen={false}
          onToggleTree={vi.fn()}
          onSelectFile={vi.fn()}
          onCloseFile={vi.fn()}
          canEditFile
          fileVisit={1}
          fileEditOwner="visit-inflight"
          onOpenFileEdit={async (file) => ({
            writer: "workspace",
            path: file.path,
            grantId: "text-inflight",
            baseContents: file.contents,
          })}
          onSaveFile={onSaveText}
          previewPlacement={placement.mode}
          activeChatSide={placement.activeChatSide}
          resolvedPreviewSide={placement.resolvedSide}
          onSelectPreviewPlacement={placement.selectPlacement}
        />
      );
    }

    let port!: LayoutPort;
    function WorkbenchHarness() {
      port = useLayoutPort();
      return (
        <>
          <TiledLayout
            port={port}
            renderSurface={(surface) =>
              surface.kind === "files" ? (
                <FilesHarness surface={surface} />
              ) : (
                <div data-testid="chat-pane">{surface.title}</div>
              )
            }
          />
          {/* As the app header does: a lone rail pane's row sits in the tab strip. */}
          <RailStripSeat port={port} />
        </>
      );
    }

    render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <WorkbenchHarness />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );

    let contextId = "";
    let filesId = "";
    act(() => {
      contextId = port.openSurface({ kind: "context", title: "Context", regionAffinity: "right", placement: "tab" });
      filesId = port.openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
        placement: "tab",
        closePolicy: "close-leaf",
      });
    });

    fireEvent.click(await screen.findByRole("button", { name: "Edit file" }));
    const dom = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".cm-editor");
      expect(el?.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("true");
      return el!;
    });
    const view = EditorView.findFromDOM(dom)!;
    act(() =>
      view.dispatch({
        changes: { from: view.state.doc.length, insert: " in-flight edit" },
        userEvent: "input",
      }),
    );

    // Dispatch Save (held pending!), then immediately relocate via pairSurface while still in flight.
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    expect(onSaveText).toHaveBeenCalledTimes(1);

    act(() => port.pairSurface!(contextId, filesId, "row"));

    // After remount, the Save lock MUST remain active — editor non-writable and Save disabled.
    await waitFor(() => {
      const savingBtn = screen.getByRole("button", { name: /Saving/i }) as HTMLButtonElement;
      expect(savingBtn.disabled).toBe(true);
    });
    fireEvent.click(screen.getByRole("button", { name: /Saving/i }));
    expect(onSaveText).toHaveBeenCalledTimes(1);

    // Rejecting the in-flight save unlocks the editor, keeps the draft, and lets retry succeed once.
    await act(async () => {
      rejectFirstSave(new Error("disk busy"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Save changes" })).toBeTruthy();
    });
    expect(document.querySelector(".cm-content")?.textContent).toContain("in-flight edit");
    expect(onSaveText).toHaveBeenCalledTimes(1);

    // Retry Save -> invokes writer a second time and resolves cleanly.
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Save file" }));
    await waitFor(() => expect(onSaveText).toHaveBeenCalledTimes(2));
    void resolveFirstSave;
  });

  it("opening a file link with an agent chat in the right rail never splits main and stays tabbed; moving back to right stays put", async () => {
    const deck = deckFile("/docs/t910-r6-notes.md");
    mockExplorerPort.readFile.mockResolvedValue(deck);
    registerPaneContribution({
      id: "files",
      title: "Files",
      kind: "native",
      cardinality: 1,
      instanceState: filesSurfaceState,
      Render: () => null,
    });

    function FilesHarness({ surface }: { surface: SurfaceInstance }) {
      usePreviewPlacement(surface.id);
      return <div data-testid="files-pane">{surface.title}</div>;
    }

    let port!: LayoutPort;
    function WorkbenchHost() {
      port = useLayoutPort();
      usePaneActivationEvents();
      return (
        <TiledLayout
          port={port}
          renderSurface={(surface) =>
            surface.kind === "files" ? (
              <FilesHarness surface={surface} />
            ) : (
              <div data-testid="chat-pane">{surface.title}</div>
            )
          }
        />
      );
    }

    render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider>
          <WindowStoreProvider>
            <LayoutStoreProvider ephemeral>
              <WorkbenchHost />
            </LayoutStoreProvider>
          </WindowStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    expect(getPreviewPlacement()).toBe("auto");

    // 1. Open an agent chat (Reviewer) in the right rail while main holds Manager's chat.
    const mainChatId = port.state.regions.main.activeSurfaceId!;
    let rightChatId = "";
    act(() => {
      rightChatId = port.openSurface({
        kind: "chat",
        title: "Bot",
        sessionId: "s_bot",
        regionAffinity: "right",
        closePolicy: "close-leaf",
      });
      port.focusSurface(mainChatId);
    });
    expect(findSurfaceRegion(port.state, rightChatId)).toBe("right");
    expect(port.state.regions.main.tree?.type).toBe("leaf");

    // 2. Click a file link from main chat: opens as a focused tab in the right rail, NEVER splitting main!
    act(() => {
      openFileInApp(deck.path);
    });
    await waitFor(() => {
      const filesId = findFilesSurfaceId(port.state);
      expect(filesId).toBeTruthy();
    });
    const filesId = findFilesSurfaceId(port.state)!;
    expect(findSurfaceRegion(port.state, filesId)).toBe("right");
    expect(port.state.activeSurfaceId).toBe(filesId);
    expect(port.state.regions.main.tree?.type).toBe("leaf");

    // 3. If auto placement falls back off the right rail when a chat holds it, it MUST add a tab
    //    in main and focus it — NEVER creating a horizontal split in main.
    act(() => {
      port.focusSurface(rightChatId);
    });
    act(() => {
      applyPreviewPlacementToLayout(port, filesId, "auto");
    });
    expect(findSurfaceRegion(port.state, filesId)).toBe("main");
    expect(port.state.activeSurfaceId).toBe(filesId);
    expect(port.state.regions.main.tree?.type).toBe("leaf");

    // 4. Moving Files back to the right rail must stay in the right rail (never auto-snapping back to a left split).
    act(() => {
      port.moveSurface(filesId, "right");
    });
    await waitFor(() => expect(findSurfaceRegion(port.state, filesId)).toBe("right"));
    expect(port.state.regions.main.tree?.type).toBe("leaf");
  });

  it("keeps Files in the right rail under default auto mode when clicking a side chat (row 3)", async () => {
    let port!: LayoutPort;
    function PlacementObserver({ filesSurfaceId }: { filesSurfaceId: string }) {
      port = useLayoutPort();
      usePreviewPlacement(filesSurfaceId);
      return null;
    }
    const { rerender } = render(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <PlacementObserver filesSurfaceId="" />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );

    let filesId = "";
    let rightChatId = "";
    act(() => {
      filesId = port.openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
        placement: "tab",
      });
      rightChatId = port.openSurface({
        kind: "chat",
        title: "Side chat",
        regionAffinity: "right",
        placement: "tab",
        params: { sessionId: "row3-side-chat" },
      });
    });
    rerender(
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral>
          <PlacementObserver filesSurfaceId={filesId} />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>,
    );
    // Focus main chat first, then click the side chat in the right rail.
    act(() => {
      const mainChatId = port.state.regions.main.activeSurfaceId!;
      port.focusSurface(mainChatId);
    });
    act(() => {
      port.focusSurface(rightChatId);
    });
    expect(findSurfaceRegion(port.state, filesId)).toBe("right");
    expect(port.state.regions.main.tree?.type).toBe("leaf");
  });

  it("PreviewPlacementMenu focuses checked item and navigates options with Arrow/Home/End keys", async () => {
    const onSelect = vi.fn();
    render(
      <PreviewPlacementMenu
        mode="bottom"
        activeChatSide="left"
        resolvedSide="right"
        livePlacement="bottom"
        onSelect={onSelect}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Preview placement/i }));
    const menu = await screen.findByRole("menu", { name: "Preview placement" });
    const items = within(menu).getAllByRole("menuitemradio");
    const checked = items.find((item) => item.getAttribute("aria-checked") === "true");
    expect(checked).toBeTruthy();
    expect(document.activeElement).toBe(checked);

    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: "End" });
    expect(document.activeElement).toBe(items[items.length - 1]);
  });
});
