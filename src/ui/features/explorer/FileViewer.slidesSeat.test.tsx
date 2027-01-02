// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  WorkspaceBinaryFileEditDiscardResult,
  WorkspaceFileEditSaveResult,
  WorkspaceStagedBinaryFileEditBeginResult,
} from "@/runtime/types/workspace";
import { FileViewer } from "@/ui/features/explorer/FileViewer";
import {
  clearRelocatedSnapshots,
  markSurfaceSuspended,
  saveRelocatedBinaryEditSnapshot,
} from "@/stores/workbench/explorer";
import {
  getFileEditorForPath,
  registerFileEditor,
  resetFileEditorsForTest,
  type BinaryEditSession,
} from "@/ui/features/explorer/fileEditorRegistry";
import {
  __resetPluginActivations,
  bundledPluginEntries,
  registerManifestPlugins,
} from "@/plugin/registerManifestPlugins";
import { bundledManifestSource, loadManifests } from "@/plugin/loadManifests";
import { resetSurfaceHeadersForTest } from "@/ui/workbench/frame/surfaceHeader";
import { setRegisteredExtensionDisabled, unregisterExtension } from "@/stores/extensions/extensionHost";
import { SlidesEditor } from "../../../../plugins/lens.slides/ui/SlidesEditor";
import { clearSlidesViewStateCacheForTest } from "../../../../plugins/lens.slides/ui/viewStateCache";
import type { SlidesInspectResult } from "../../../../plugins/lens.slides/ui/types";
import {
  FIFTY_MIB,
  asInvoke,
  createDeferred,
  createFakeSlidesBackend,
  makeDeckFile,
  makeSampleSlides,
} from "../../../../plugins/lens.slides/ui/slidesTestHelpers";

vi.mock("@/ui/features/explorer/PdfFileViewer", () => ({
  PdfFileViewer: () => null,
}));

afterEach(async () => {
  cleanup();
  clearSlidesViewStateCacheForTest();
  resetFileEditorsForTest();
  resetSurfaceHeadersForTest();
  __resetPluginActivations();
  setRegisteredExtensionDisabled("lens.slides", false);
  await unregisterExtension("lens.slides");
  delete window.lensElectron;
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function startEditingSlides() {
  // The canvas renders before the editor publishes its edit capability.
  const button = await waitFor(() => {
    const edit = screen.getByRole<HTMLButtonElement>("button", { name: "Edit file" });
    expect(edit.disabled).toBe(false);
    expect(edit.getAttribute("aria-disabled")).not.toBe("true");
    return edit;
  });
  fireEvent.click(button);
  await screen.findByTestId("slides-edit-toolbar");
}

describe("FileViewer seating of lens.slides", () => {
  it("wires validation error via beforeSaveValidate into FileViewer FileEditBar data-error=true with Retry validate", async () => {
    const backend = createFakeSlidesBackend();
    backend.setValidateResult({
      valid: false,
      errors: ["Broken relationship rId4 on slide2.xml"],
    });

    registerFileEditor({
      id: "lens.slides:slides",
      pluginId: "lens.slides",
      title: "Slides",
      extensions: [".pptx", ".ppt"],
      binaryCapable: true,
      maxEditBytes: FIFTY_MIB,
      Component: (seatProps) => (
        <SlidesEditor {...seatProps} invoke={backend.invoke} />
      ),
    });

    const onBegin = vi.fn(
      async (path: string): Promise<WorkspaceStagedBinaryFileEditBeginResult> => ({
        path,
        editable: true,
        reason: null,
        grant_id: "grant-val",
        staged_path: "/tmp/staging/val.pptx",
        size_bytes: 1_468_006,
        sha256: "abc",
      }),
    );
    const onSave = vi.fn(
      async (): Promise<WorkspaceFileEditSaveResult> => ({
        status: "saved",
        refusal: null,
        message: null,
        path: "/decks/q4-lens-launch.pptx",
        written: true,
        replayed: false,
        size_bytes: 1_468_006,
      }),
    );
    const onDiscard = vi.fn(
      async (grantId: string): Promise<WorkspaceBinaryFileEditDiscardResult> => ({
        discarded: true,
        grant_id: grantId,
        reason: null,
      }),
    );

    const file = makeDeckFile();
    render(
      <FileViewer
        file={file}
        openPaths={[file.path]}
        activePath={file.path}
        loading={false}
        error={null}
        treeOpen={false}
        onToggleTree={vi.fn()}
        onSelectFile={vi.fn()}
        onCloseFile={vi.fn()}
        canEditFile
        fileVisit={1}
        fileEditOwner="visit-val"
        onBeginBinaryFileEdit={onBegin}
        onSaveBinaryFileEdit={onSave}
        onDiscardBinaryFileEdit={onDiscard}
      />,
    );

    await screen.findByTestId("slides-canvas");
    await startEditingSlides();

    // Make an edit by clicking Bold so Save changes activates.
    fireEvent.click(screen.getByRole("button", { name: "Bold" }));
    await waitFor(() =>
      expect(screen.getByText("Unsaved · 1 edit")).toBeTruthy(),
    );

    // Click Save changes -> validation fails -> FileEditBar shows data-error="true" & Retry validate.
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const editBar = await waitFor(() => {
      const bar = document.querySelector<HTMLElement>(".file-edit-bar")!;
      expect(bar.getAttribute("data-error")).toBe("true");
      return bar;
    });
    expect(within(editBar).getByText(/Broken relationship rId4/)).toBeTruthy();
    expect(within(editBar).getByRole("button", { name: "Retry validate" })).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();

    // Fix validation and click Retry validate -> confirms cleanly.
    backend.setValidateResult({ valid: true, errors: [] });
    fireEvent.click(within(editBar).getByRole("button", { name: "Retry validate" }));
    await waitFor(() =>
      expect(editBar.getAttribute("data-confirming")).toBe("true"),
    );
  });

  it("restores saved baseline on Discard and exports 16:9 HTML via window.lensElectron.exportSlidesPdf", async () => {
    const backend = createFakeSlidesBackend();
    const notify = vi.fn();
    const exportSlidesPdf = vi.fn(async () => ({
      saved: true as const,
      path: "/exports/q4-lens-launch.pdf",
    }));
    window.lensElectron = {
      exportSlidesPdf,
    } as unknown as Window["lensElectron"];

    registerFileEditor({
      id: "lens.slides:slides",
      pluginId: "lens.slides",
      title: "Slides",
      extensions: [".pptx", ".ppt"],
      binaryCapable: true,
      maxEditBytes: FIFTY_MIB,
      Component: (seatProps) => (
        <SlidesEditor {...seatProps} invoke={backend.invoke} notify={notify} />
      ),
    });

    const onBegin = vi.fn(
      async (path: string): Promise<WorkspaceStagedBinaryFileEditBeginResult> => ({
        path,
        editable: true,
        reason: null,
        grant_id: "grant-discard",
        staged_path: "/tmp/staging/discard.pptx",
        size_bytes: 1_468_006,
        sha256: "abc",
      }),
    );
    const onDiscard = vi.fn(
      async (grantId: string): Promise<WorkspaceBinaryFileEditDiscardResult> => {
        backend.resetStagedToSaved();
        return { discarded: true, grant_id: grantId, reason: null };
      },
    );

    const file = makeDeckFile();
    render(
      <FileViewer
        file={file}
        openPaths={[file.path]}
        activePath={file.path}
        loading={false}
        error={null}
        treeOpen={false}
        onToggleTree={vi.fn()}
        onSelectFile={vi.fn()}
        onCloseFile={vi.fn()}
        canEditFile
        fileVisit={1}
        fileEditOwner="visit-discard"
        onBeginBinaryFileEdit={onBegin}
        onSaveBinaryFileEdit={vi.fn()}
        onDiscardBinaryFileEdit={onDiscard}
      />,
    );

    await screen.findByTestId("slides-canvas");

    // Export PDF button in FileViewer calls electron bridge with 16:9 print HTML & defaultFileName.
    fireEvent.click(await screen.findByRole("button", { name: "Export PDF" }));
    await waitFor(() =>
      expect(exportSlidesPdf).toHaveBeenCalledWith(
        expect.objectContaining({
          defaultFileName: "q4-lens-launch.pdf",
          html: expect.stringContaining("@page { size: 13.333in 7.500in; margin: 0; }"),
        }),
      ),
    );
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith({
        kind: "success",
        message: "Exported PDF to /exports/q4-lens-launch.pdf",
      }),
    );

    // Enter Edit mode, add a slide (2 -> 3), then click Discard edits -> restores 2 saved slides!
    await startEditingSlides();
    fireEvent.click(screen.getByRole("button", { name: "Toggle slide filmstrip" }));
    fireEvent.click(screen.getByRole("button", { name: "Add slide" }));
    await waitFor(() =>
      expect(screen.getByTestId("slides-nav-count").textContent).toBe("2 / 3"),
    );

    act(() => setRegisteredExtensionDisabled("lens.slides", true));
    expect(getFileEditorForPath("another.pptx")).toBeNull();
    expect(screen.getByTestId("slides-nav-count").textContent).toBe("2 / 3");
    expect(onDiscard).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Discard edits" }));
    await waitFor(() => expect(screen.queryByTestId("slides-editor")).toBeNull());
    expect(getFileEditorForPath(file.path)).toBeNull();
    expect(screen.getByText(/Presentation preview/i)).toBeTruthy();
    act(() => setRegisteredExtensionDisabled("lens.slides", false));
    await screen.findByTestId("slides-canvas");
    await waitFor(() =>
      expect(screen.getByTestId("slides-nav-count").textContent).toBe("2 / 2"),
    );
    expect(screen.getByTestId("slides-editor").getAttribute("data-mode")).toBe("read");
  });

  it("registers bundled lens.slides via registerManifestPlugins and routes .pptx to SlidesEditor instead of RoutedPreviewStub", async () => {
    const slidesManifest = loadManifests(bundledManifestSource()).filter(
      (item) => item.pluginId === "lens.slides",
    );
    expect(slidesManifest).toHaveLength(1);
    expect(slidesManifest[0]?.error).toBeNull();

    const entries = bundledPluginEntries();
    expect(entries["lens.slides"]).toBeTypeOf("function");

    const reg = registerManifestPlugins({
      manifests: slidesManifest,
      entries,
    });
    expect(reg.registered).toContain("lens.slides");
    expect(reg.failed).toEqual([]);

    const seated = getFileEditorForPath("/decks/q4-lens-launch.pptx");
    expect(seated?.id).toBe("lens.slides:slides");

    // Mock Electron invoke for slides.inspect so the real activated plugin loads cleanly.
    window.lensElectron = {
      invoke: vi.fn(async (command: string): Promise<SlidesInspectResult> => {
        if (command === "slides.inspect") {
          return {
            path: "/decks/q4-lens-launch.pptx",
            extension: ".pptx",
            sizeBytes: 1_468_006,
            legacyPpt: false,
            oversize: false,
            officecliAvailable: true,
            officecliVersion: "1.0.87",
            widthPt: 960,
            heightPt: 540,
            widthPx: 1280,
            heightPx: 720,
            aspectRatio: "16:9",
            slideCount: 2,
            slides: makeSampleSlides(),
            canUndo: false,
            canRedo: false,
            undoDepth: 0,
            redoDepth: 0,
            error: null,
          };
        }
        throw new Error(`Unexpected command: ${command}`);
      }),
    } as unknown as Window["lensElectron"];

    const file = makeDeckFile();
    render(
      <FileViewer
        file={file}
        openPaths={[file.path]}
        activePath={file.path}
        loading={false}
        error={null}
        treeOpen={false}
        onToggleTree={vi.fn()}
        onSelectFile={vi.fn()}
        onCloseFile={vi.fn()}
        canEditFile
        fileVisit={1}
        fileEditOwner="visit-bundled"
      />,
    );

    await screen.findByTestId("slides-editor");
    await screen.findByTestId("slides-canvas");
    expect(screen.queryByText(/Presentation preview/i)).toBeNull();
    expect(screen.getByTestId("slides-nav-count").textContent).toBe("1 / 2");
  });

  it("freezes SlidesEditor mutations during validation & confirmation, flushes debounced edits cleanly on Save/Export/Save & Leave, and gates undo/redo", async () => {
    const backend = createFakeSlidesBackend();
    const validateGate = createDeferred<void>();
    let gateNextValidate = false;
    const controlledInvoke = asInvoke(
      async <T = unknown,>(verb: string, args: Record<string, unknown> = {}): Promise<T> => {
        if (verb === "validate" && gateNextValidate) {
          gateNextValidate = false;
          await validateGate.promise;
        }
        return backend.invoke<T>(verb, args);
      },
    );

    const notify = vi.fn();
    const exportSlidesPdf = vi.fn(async () => ({ saved: true, path: "/tmp/synced.pdf" }));
    window.lensElectron = { exportSlidesPdf } as unknown as Window["lensElectron"];

    registerFileEditor({
      id: "lens.slides:slides",
      pluginId: "lens.slides",
      title: "Slides",
      extensions: [".pptx", ".ppt"],
      binaryCapable: true,
      maxEditBytes: FIFTY_MIB,
      Component: (seatProps) => (
        <SlidesEditor {...seatProps} invoke={controlledInvoke} notify={notify} />
      ),
    });

    let grantSeq = 0;
    const onBegin = vi.fn(
      async (path: string): Promise<WorkspaceStagedBinaryFileEditBeginResult> => ({
        path,
        editable: true,
        reason: null,
        grant_id: `grant-freeze-${++grantSeq}`,
        staged_path: `/tmp/staging/freeze-${grantSeq}.pptx`,
        size_bytes: 1_468_006,
        sha256: `freeze-${grantSeq}`,
      }),
    );
    const onSave = vi.fn(
      async (): Promise<WorkspaceFileEditSaveResult> => {
        backend.commitStagedToSaved();
        return {
          status: "saved",
          refusal: null,
          message: null,
          path: "/decks/q4-lens-launch.pptx",
          written: true,
          replayed: false,
          size_bytes: 1_468_006,
        };
      },
    );
    const onDiscard = vi.fn(
      async (grantId: string): Promise<WorkspaceBinaryFileEditDiscardResult> => ({
        discarded: true,
        grant_id: grantId,
        reason: null,
      }),
    );

    const file = makeDeckFile();
    render(
      <FileViewer
        file={file}
        openPaths={[file.path]}
        activePath={file.path}
        loading={false}
        error={null}
        treeOpen={false}
        onToggleTree={vi.fn()}
        onSelectFile={vi.fn()}
        onCloseFile={vi.fn()}
        canEditFile
        fileVisit={1}
        fileEditOwner="visit-freeze"
        onBeginBinaryFileEdit={onBegin}
        onSaveBinaryFileEdit={onSave}
        onDiscardBinaryFileEdit={onDiscard}
      />,
    );

    await screen.findByTestId("slides-canvas");
    await startEditingSlides();
    fireEvent.click(screen.getByRole("button", { name: "Toggle slide filmstrip" }));

    // 1. Type a debounced inline title edit (not yet flushed to backend).
    const titleEl = document.querySelector<HTMLElement>(
      '.sl-el[data-path="/slide[1]/shape[@id=2]"]',
    )!;
    fireEvent.click(titleEl);
    const editorInput = await screen.findByTestId("slides-inline-text-editor");
    fireEvent.change(editorInput, { target: { value: "Flushed On Save" } });
    expect(backend.getStagedSlides()[0]?.title).toBe("Native Files & Agent Workbench");

    // 2. Click Save changes with validation gated -> debounced set_text flushes, then validating freezes mutations.
    gateNextValidate = true;
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(backend.getStagedSlides()[0]?.title).toBe("Flushed On Save");
    });
    // While validating, toolbar & filmstrip buttons are frozen (disabled) and keyboard undo does not fire apply_ops.
    expect((screen.getByRole("button", { name: "Bold" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Add slide" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(true);
    const applyCallsDuringValidate = backend.calls.filter((c) => c.verb === "apply_ops").length;
    fireEvent.keyDown(document, { key: "z", ctrlKey: true });
    expect(backend.calls.filter((c) => c.verb === "apply_ops").length).toBe(applyCallsDuringValidate);

    // Resolve validate -> confirmation opens cleanly and mutations remain frozen!
    await act(async () => {
      validateGate.resolve();
      await Promise.resolve();
    });
    const editBar = await waitFor(() => {
      const bar = document.querySelector<HTMLElement>(".file-edit-bar")!;
      expect(bar.getAttribute("data-confirming")).toBe("true");
      return bar;
    });
    expect((screen.getByRole("button", { name: "Insert text box" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Add slide" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("Speaker notes") as HTMLTextAreaElement).readOnly).toBe(true);
    fireEvent.change(screen.getByLabelText("Speaker notes"), {
      target: { value: "Should be blocked while confirming" },
    });
    fireEvent.keyDown(document, { key: "z", ctrlKey: true });
    expect(backend.calls.filter((c) => c.verb === "apply_ops").length).toBe(applyCallsDuringValidate);

    // 3. Cancel confirmation -> undo & redo work again cleanly.
    fireEvent.click(within(editBar).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => {
      expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => {
      expect(backend.getStagedSlides()[0]?.title).toBe("Native Files & Agent Workbench");
    });
    fireEvent.click(screen.getByRole("button", { name: "Redo" }));
    await waitFor(() => {
      expect(backend.getStagedSlides()[0]?.title).toBe("Flushed On Save");
    });

    // 4. Edit speaker notes (debounced) and trigger Export PDF -> ensureStageSyncedForOutput flushes notes first.
    fireEvent.change(screen.getByLabelText("Speaker notes"), {
      target: { value: "Notes flushed by Export PDF" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Export PDF" }));
    await waitFor(() => expect(exportSlidesPdf).toHaveBeenCalledTimes(1));
    expect(backend.getStagedSlides()[0]?.notes).toBe("Notes flushed by Export PDF");

    // 5. Save & Leave validation gate: fail validation first -> refuses leave, then pass -> saves & switches to Read.
    backend.setValidateResult({ valid: false, errors: ["broken slide ref on leave"] });
    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    expect(screen.getByText("Unsaved changes in q4-lens-launch.pptx")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save & switch to Read" }));
    await waitFor(() => {
      expect(editBar.getAttribute("data-error")).toBe("true");
    });
    expect(onSave).not.toHaveBeenCalled();

    backend.setValidateResult({ valid: true, errors: [] });
    fireEvent.click(within(editBar).getByRole("button", { name: "Retry validate" }));
    await waitFor(() => {
      expect(editBar.getAttribute("data-confirming")).toBe("true");
    });
    fireEvent.click(within(editBar).getByRole("button", { name: "Save file" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

    // Make a new edit on the rotated session and verify Save & switch to Read succeeds cleanly.
    await waitFor(() => {
      expect((screen.getByRole("button", { name: "Bold" }) as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Bold" }));
    await waitFor(() => expect(screen.getByText("Unsaved · 1 edit")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    fireEvent.click(screen.getByRole("button", { name: "Save & switch to Read" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByTestId("slides-editor").getAttribute("data-mode")).toBe("read"),
    );
  });

  it("acknowledges an already-staged blur draft on remount (host Save while inspecting)", async () => {
    clearSlidesViewStateCacheForTest();
    const backend = createFakeSlidesBackend();
    let releaseApply!: () => void;
    let applyDispatched = false;
    let holdInspect = false;
    let releaseInspect!: () => void;
    const gatedInvoke = asInvoke((async (verb: string, args: Record<string, unknown>) => {
      if (verb === "apply_ops" && !applyDispatched) {
        applyDispatched = true;
        await new Promise<void>((resolve) => {
          releaseApply = resolve;
        });
      }
      if (verb === "inspect" && holdInspect) {
        const inspected = await backend.invoke(verb, args);
        await new Promise<void>((resolve) => {
          releaseInspect = resolve;
        });
        return inspected;
      }
      return backend.invoke(verb, args);
    }) as (...args: never[]) => unknown);
    const deck = makeDeckFile("/decks/blur-stage-race.pptx");
    const binarySession: BinaryEditSession = {
      grantId: "grant-blur-race",
      stagedPath: "/tmp/staging/grant-blur-race.pptx",
      sha256: "sha-blur-race",
      sizeBytes: deck.size_bytes,
    };

    const mount1 = render(
      <SlidesEditor
        file={deck}
        visitId="visit-blur-race"
        mode="edit"
        dirty={false}
        saving={false}
        binarySession={binarySession}
        onDirtyChange={vi.fn()}
        onValidationErrorChange={vi.fn()}
        onEditCapabilityChange={vi.fn()}
        onStatusChange={vi.fn()}
        registerBeforeSaveValidate={vi.fn()}
        registerDiscardHandler={vi.fn()}
        registerExportPdfHandler={vi.fn()}
        onOpenDefault={vi.fn()}
        onRequestModeChange={vi.fn()}
        invoke={gatedInvoke}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Notes/i })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Notes/i }));
    const notesArea = await screen.findByLabelText("Speaker notes");
    fireEvent.change(notesArea, {
      target: { value: "Staged during hide" },
    });
    fireEvent.blur(notesArea);
    await waitFor(() => expect(applyDispatched).toBe(true));
    mount1.unmount();
    await act(async () => {
      releaseApply();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(backend.getStagedSlides()[0]?.notes).toBe("Staged during hide");
    });
    expect(backend.calls.filter((c) => c.verb === "apply_ops")).toHaveLength(1);

    holdInspect = true;
    const surfaceId = "review-pending-slides-inspect";
    markSurfaceSuspended(surfaceId);
    saveRelocatedBinaryEditSnapshot(surfaceId, {
      ...binarySession,
      path: deck.path,
      visitId: "visit-blur-race",
      dirty: true,
      editCount: 1,
      confirmingSave: false,
      validationError: null,
      saveError: null,
    });
    registerFileEditor({
      id: "lens.slides:slides",
      pluginId: "lens.slides",
      title: "Slides",
      extensions: [".pptx"],
      binaryCapable: true,
      maxEditBytes: FIFTY_MIB,
      Component: (props) => <SlidesEditor {...props} invoke={gatedInvoke} />,
    });
    const host = render(
      <FileViewer
        surfaceId={surfaceId}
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
        fileEditOwner="visit-blur-race"
        onBeginBinaryFileEdit={vi.fn()}
        onSaveBinaryFileEdit={vi.fn()}
        onDiscardBinaryFileEdit={vi.fn()}
      />,
    );
    try {
      await waitFor(() => expect(releaseInspect).toBeTypeOf("function"));
      const early = screen.queryByRole<HTMLButtonElement>("button", { name: "Save changes" });
      const clickedEarly = Boolean(early && !early.disabled);
      if (clickedEarly) fireEvent.click(early!);
      await act(async () => releaseInspect());
      await screen.findByTestId("slides-canvas");
      if (!clickedEarly) fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
      await waitFor(() => expect(backend.calls.filter((c) => c.verb === "validate")).toHaveLength(1));
      await waitFor(() => expect(screen.queryByRole("button", { name: /Validating/ })).toBeNull());
      const firstClickConfirmed = Boolean(screen.queryByRole("button", { name: "Save file" }));
      expect(firstClickConfirmed).toBe(true);
      expect(backend.calls.filter((c) => c.verb === "apply_ops")).toHaveLength(1);
    } finally {
      host.unmount();
      clearRelocatedSnapshots(surfaceId);
    }
  });
});
