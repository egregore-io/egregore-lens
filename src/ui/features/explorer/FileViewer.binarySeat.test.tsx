// @vitest-environment jsdom
import { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileReadResult } from "@/lib/types";
import type {
  WorkspaceStagedBinaryFileEditBeginResult,
  WorkspaceBinaryFileEditDiscardResult,
  WorkspaceFileEditSaveResult,
} from "@/runtime/types/workspace";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import { resetSurfaceHeadersForTest } from "@/ui/workbench/frame/surfaceHeader";
import { FileViewer } from "./FileViewer";
import {
  registerFileEditor,
  resetFileEditorsForTest,
  type SeatedFileEditorProps,
} from "./fileEditorRegistry";

vi.mock("./PdfFileViewer", () => ({ PdfFileViewer: () => null }));

const FIFTY_MIB = 50 * 1024 * 1024;

function deckFile(
  path = "/decks/q4-lens-launch.pptx",
  sizeBytes = 1_400_000,
): WorkspaceFileReadResult {
  return {
    binary: true,
    contents: "",
    lines: 0,
    path,
    size_bytes: sizeBytes,
    tokens: 0,
    ...({ [["trunca", "ted"].join("")]: false } as object),
  } as WorkspaceFileReadResult;
}

function saveResult(
  overrides: Partial<WorkspaceFileEditSaveResult> = {},
): WorkspaceFileEditSaveResult {
  return {
    status: "saved",
    refusal: null,
    message: null,
    path: "/decks/q4-lens-launch.pptx",
    written: true,
    replayed: false,
    size_bytes: 1_400_000,
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type MockSlidesHarness = {
  validateResult: { valid: boolean; errors: string[] };
  validateFn?: () => Promise<{ valid: boolean; errors: string[] }>;
  onDiscard: () => void;
  onExportPdf: () => void;
  latestProps: SeatedFileEditorProps | null;
};

function registerMockSlidesEditor(harness: MockSlidesHarness) {
  function MockSlidesEditor(props: SeatedFileEditorProps) {
    harness.latestProps = props;
    const isLegacyPpt = props.file.path.toLowerCase().endsWith(".ppt");

    useEffect(() => {
      if (isLegacyPpt) {
        props.onEditCapabilityChange({
          editable: false,
          disabledReason: "Legacy .ppt format — save as .pptx to edit",
        });
      } else {
        props.onEditCapabilityChange({ editable: true, disabledReason: null });
      }
      props.onStatusChange({
        left: isLegacyPpt
          ? "PPT · Read-only legacy deck"
          : "PPTX · 16:9 widescreen · 1.4 MB · officecli v1.0.87 (surgical OOXML)",
        right: `Slide 2 of 6 · ${props.mode === "edit" ? "Edit mode" : "Read mode"}`,
      });
      props.registerBeforeSaveValidate(async () =>
        harness.validateFn ? harness.validateFn() : harness.validateResult,
      );
      props.registerDiscardHandler(harness.onDiscard);
      props.registerExportPdfHandler(harness.onExportPdf);
      return () => {
        props.registerBeforeSaveValidate(null);
        props.registerDiscardHandler(null);
        props.registerExportPdfHandler(null);
      };
    }, [
      isLegacyPpt,
      props.file.path,
      props.mode,
      props.onEditCapabilityChange,
      props.onStatusChange,
      props.registerBeforeSaveValidate,
      props.registerDiscardHandler,
      props.registerExportPdfHandler,
    ]);

    return (
      <div
        data-testid="mock-slides-editor"
        data-mode={props.mode}
        data-grant-id={props.binarySession?.grantId ?? ""}
        data-staged-path={props.binarySession?.stagedPath ?? ""}
      >
        <span>Slides: {props.file.path}</span>
        <button
          type="button"
          onClick={() => props.onDirtyChange(true, 2)}
        >
          Make 2 edits
        </button>
      </div>
    );
  }

  return registerFileEditor({
    id: "lens.slides:slides",
    pluginId: "lens.slides",
    title: "Slides",
    extensions: [".pptx", ".ppt"],
    binaryCapable: true,
    maxEditBytes: FIFTY_MIB,
    Component: MockSlidesEditor,
  });
}

afterEach(() => {
  cleanup();
  resetFileEditorsForTest();
  resetSurfaceHeadersForTest();
  vi.clearAllMocks();
});

describe("FileViewer binary fileEditors seat + C30 binary save flow", () => {
  it("mounts seated binary editor in place of RoutedPreviewStub, renders status overrides, and wires Export PDF", async () => {
    const harness: MockSlidesHarness = {
      validateResult: { valid: true, errors: [] },
      onDiscard: vi.fn(),
      onExportPdf: vi.fn(),
      latestProps: null,
    };
    registerMockSlidesEditor(harness);

    const file = deckFile();
    render(
      <SurfaceFrame
        frameKey="files-slides"
        placement="rail"
        title="Files"
        policy={() => ({ placement: "rail", title: "Files", handlers: {} })}
      >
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
          onOpenDefault={vi.fn()}
          canEditFile
          fileVisit={1}
          fileEditOwner="visit-1"
          onBeginBinaryFileEdit={vi.fn()}
          onSaveBinaryFileEdit={vi.fn()}
          onDiscardBinaryFileEdit={vi.fn()}
        />
      </SurfaceFrame>,
    );

    expect(screen.getByTestId("mock-slides-editor")).toBeTruthy();
    expect(screen.queryByText(/Presentation preview/i)).toBeNull();
    expect(
      screen.getByText(/PPTX · 16:9 widescreen · 1\.4 MB · officecli v1\.0\.87/),
    ).toBeTruthy();
    expect(screen.getByText("Slide 2 of 6 · Read mode")).toBeTruthy();

    const frameRow = document.querySelector<HTMLElement>("[data-surface-frame-row]")!;
    const exportBtn = await within(frameRow).findByRole("button", { name: "Export PDF" });
    fireEvent.click(exportBtn);
    expect(harness.onExportPdf).toHaveBeenCalledTimes(1);
  });

  it("handles full C30 binary edit lifecycle: begin -> dirty -> validate error -> retry validate -> confirm save -> rotate session", async () => {
    const harness: MockSlidesHarness = {
      validateResult: {
        valid: false,
        errors: ["Broken relationship rId4 on slide2.xml"],
      },
      onDiscard: vi.fn(),
      onExportPdf: vi.fn(),
      latestProps: null,
    };
    registerMockSlidesEditor(harness);

    let grantSeq = 0;
    const onBeginBinaryFileEdit = vi.fn(
      async (path: string): Promise<WorkspaceStagedBinaryFileEditBeginResult> => ({
        path,
        editable: true,
        reason: null,
        grant_id: `grant-${++grantSeq}`,
        staged_path: `/tmp/staging/grant-${grantSeq}.pptx`,
        size_bytes: 1_400_000,
        sha256: "abc123",
      }),
    );
    const onSaveBinaryFileEdit = vi.fn(
      async (): Promise<WorkspaceFileEditSaveResult> => saveResult(),
    );
    const onDiscardBinaryFileEdit = vi.fn(
      async (grantId: string): Promise<WorkspaceBinaryFileEditDiscardResult> => ({
        discarded: true,
        grant_id: grantId,
        reason: null,
      }),
    );
    const onBinaryFileSaved = vi.fn(async () => deckFile());

    const file = deckFile();
    const { unmount } = render(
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
        fileEditOwner="visit-abc"
        onBeginBinaryFileEdit={onBeginBinaryFileEdit}
        onSaveBinaryFileEdit={onSaveBinaryFileEdit}
        onDiscardBinaryFileEdit={onDiscardBinaryFileEdit}
        onBinaryFileSaved={onBinaryFileSaved}
      />,
    );

    // 1. Enter Edit mode -> calls beginBinaryWorkspaceFileEdit with visitId.
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() =>
      expect(screen.getByTestId("mock-slides-editor").getAttribute("data-mode")).toBe("edit"),
    );
    expect(onBeginBinaryFileEdit).toHaveBeenCalledWith(file.path, "visit-abc");
    expect(screen.getByTestId("mock-slides-editor").getAttribute("data-grant-id")).toBe("grant-1");
    expect(screen.getByText("No changes")).toBeTruthy();

    // 2. Make 2 edits -> FileEditBar shows "Unsaved · 2 edits".
    fireEvent.click(screen.getByRole("button", { name: "Make 2 edits" }));
    expect(screen.getByText("Unsaved · 2 edits")).toBeTruthy();

    // 3. Click Save changes -> validation FAILS -> data-error="true", NEVER calls saveBinaryWorkspaceFileEdit!
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const editBar = await waitFor(() => {
      const bar = document.querySelector<HTMLElement>(".file-edit-bar")!;
      expect(bar.getAttribute("data-error")).toBe("true");
      return bar;
    });
    expect(within(editBar).getByText("officecli validate failed")).toBeTruthy();
    expect(within(editBar).getByText(/Broken relationship rId4/)).toBeTruthy();
    expect(onSaveBinaryFileEdit).not.toHaveBeenCalled();

    // 4. Fix validation and click Retry validate -> enters confirmingSave!
    harness.validateResult = { valid: true, errors: [] };
    fireEvent.click(within(editBar).getByRole("button", { name: "Retry validate" }));
    await waitFor(() =>
      expect(editBar.getAttribute("data-confirming")).toBe("true"),
    );
    expect(editBar.getAttribute("data-error")).toBe("false");
    expect(within(editBar).getByText("Save changes to q4-lens-launch.pptx?")).toBeTruthy();
    expect(
      within(editBar).getByText(/officecli validate: no new errors · atomic rename/),
    ).toBeTruthy();
    expect(onSaveBinaryFileEdit).not.toHaveBeenCalled();

    // 5. Confirm Save file -> commits C30 save, refreshes file, and rotates cleanly to grant-2!
    fireEvent.click(within(editBar).getByRole("button", { name: "Save file" }));
    await waitFor(() => expect(onSaveBinaryFileEdit).toHaveBeenCalledTimes(1));
    expect(onSaveBinaryFileEdit).toHaveBeenCalledWith(
      expect.objectContaining({
        grantId: "grant-1",
        path: file.path,
        stagedPath: "/tmp/staging/grant-1.pptx",
        visitId: "visit-abc",
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("mock-slides-editor").getAttribute("data-grant-id")).toBe("grant-2"),
    );
    expect(onBinaryFileSaved).toHaveBeenCalledWith(file.path);
    expect(screen.getByText("No changes")).toBeTruthy();

    // 6. Unmount deterministically discards active grant-2.
    unmount();
    expect(onDiscardBinaryFileEdit).toHaveBeenCalledWith("grant-2", "visit-abc");
  });

  it("preserves dirty edits on C30 save refusal and discards cleanly when user clicks Discard edits", async () => {
    const harness: MockSlidesHarness = {
      validateResult: { valid: true, errors: [] },
      onDiscard: vi.fn(),
      onExportPdf: vi.fn(),
      latestProps: null,
    };
    registerMockSlidesEditor(harness);

    const onBeginBinaryFileEdit = vi.fn(
      async (path: string): Promise<WorkspaceStagedBinaryFileEditBeginResult> => ({
        path,
        editable: true,
        reason: null,
        grant_id: "grant-refuse",
        staged_path: "/tmp/staging/grant-refuse.pptx",
        size_bytes: 1_400_000,
        sha256: "abc123",
      }),
    );
    const onSaveBinaryFileEdit = vi.fn(
      async (): Promise<WorkspaceFileEditSaveResult> =>
        saveResult({
          status: "refused",
          written: false,
          refusal: "target_changed",
          message: "File changed on disk since editing began.",
        }),
    );
    const onDiscardBinaryFileEdit = vi.fn(
      async (grantId: string): Promise<WorkspaceBinaryFileEditDiscardResult> => ({
        discarded: true,
        grant_id: grantId,
        reason: null,
      }),
    );

    const file = deckFile();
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
        fileEditOwner="visit-refuse"
        onBeginBinaryFileEdit={onBeginBinaryFileEdit}
        onSaveBinaryFileEdit={onSaveBinaryFileEdit}
        onDiscardBinaryFileEdit={onDiscardBinaryFileEdit}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() =>
      expect(screen.getByTestId("mock-slides-editor").getAttribute("data-mode")).toBe("edit"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Make 2 edits" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save file" }));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "File changed on disk since editing began.",
      ),
    );
    // User edits & grant remain intact!
    expect(screen.getByTestId("mock-slides-editor").getAttribute("data-grant-id")).toBe(
      "grant-refuse",
    );
    expect(screen.getByText("Unsaved · 2 edits")).toBeTruthy();

    // Discard edits calls seated discard handler + discards grant and returns to Read mode.
    fireEvent.click(screen.getByRole("button", { name: "Discard edits" }));
    await waitFor(() =>
      expect(screen.getByTestId("mock-slides-editor").getAttribute("data-mode")).toBe("read"),
    );
    expect(harness.onDiscard).toHaveBeenCalledTimes(1);
    expect(onDiscardBinaryFileEdit).toHaveBeenCalledWith("grant-refuse", "visit-refuse");
  });

  it("enforces leave guard on Read switch and tab switch, and immediately discards orphaned grants on stale epoch", async () => {
    const harness: MockSlidesHarness = {
      validateResult: { valid: true, errors: [] },
      onDiscard: vi.fn(),
      onExportPdf: vi.fn(),
      latestProps: null,
    };
    registerMockSlidesEditor(harness);

    const deferredBegin = createDeferred<WorkspaceStagedBinaryFileEditBeginResult>();
    const onBeginBinaryFileEdit = vi.fn(() => deferredBegin.promise);
    const onSaveBinaryFileEdit = vi.fn(
      async (): Promise<WorkspaceFileEditSaveResult> => saveResult(),
    );
    const onDiscardBinaryFileEdit = vi.fn(
      async (grantId: string): Promise<WorkspaceBinaryFileEditDiscardResult> => ({
        discarded: true,
        grant_id: grantId,
        reason: null,
      }),
    );
    const onSelectFile = vi.fn();

    const deckA = deckFile("/decks/a.pptx");
    const deckB = deckFile("/decks/b.pptx");
    const view = render(
      <FileViewer
        file={deckA}
        openPaths={[deckA.path, deckB.path]}
        activePath={deckA.path}
        loading={false}
        error={null}
        treeOpen={false}
        onToggleTree={vi.fn()}
        onSelectFile={onSelectFile}
        onCloseFile={vi.fn()}
        canEditFile
        fileVisit={1}
        fileEditOwner="visit-stale"
        onBeginBinaryFileEdit={onBeginBinaryFileEdit}
        onSaveBinaryFileEdit={onSaveBinaryFileEdit}
        onDiscardBinaryFileEdit={onDiscardBinaryFileEdit}
      />,
    );

    // Start Edit on deckA, then immediately switch props to deckB BEFORE begin resolves!
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    expect(onBeginBinaryFileEdit).toHaveBeenCalledTimes(1);

    view.rerender(
      <FileViewer
        file={deckB}
        openPaths={[deckA.path, deckB.path]}
        activePath={deckB.path}
        loading={false}
        error={null}
        treeOpen={false}
        onToggleTree={vi.fn()}
        onSelectFile={onSelectFile}
        onCloseFile={vi.fn()}
        canEditFile
        fileVisit={2}
        fileEditOwner="visit-stale"
        onBeginBinaryFileEdit={onBeginBinaryFileEdit}
        onSaveBinaryFileEdit={onSaveBinaryFileEdit}
        onDiscardBinaryFileEdit={onDiscardBinaryFileEdit}
      />,
    );

    // Now the stale begin resolves with an orphaned grant -> MUST be discarded immediately!
    await act(async () => {
      deferredBegin.resolve({
        path: deckA.path,
        editable: true,
        reason: null,
        grant_id: "orphan-grant-1",
        staged_path: "/tmp/staging/orphan-grant-1.pptx",
        size_bytes: 1_400_000,
        sha256: "stale",
      });
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(onDiscardBinaryFileEdit).toHaveBeenCalledWith("orphan-grant-1", "visit-stale"),
    );
    expect(screen.getByTestId("mock-slides-editor").getAttribute("data-mode")).toBe("read");

    // Now test dirty leave guard on deckB -> Save & switch.
    onBeginBinaryFileEdit.mockResolvedValueOnce({
      path: deckB.path,
      editable: true,
      reason: null,
      grant_id: "grant-b",
      staged_path: "/tmp/staging/grant-b.pptx",
      size_bytes: 1_400_000,
      sha256: "bbb",
    });
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() =>
      expect(screen.getByTestId("mock-slides-editor").getAttribute("data-mode")).toBe("edit"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Make 2 edits" }));

    // Try switching to Read -> leave guard appears.
    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    expect(screen.getByText("Unsaved changes in b.pptx")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save & switch to Read" }));
    await waitFor(() => expect(onSaveBinaryFileEdit).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId("mock-slides-editor").getAttribute("data-mode")).toBe("read"),
    );
  });

  it("disables Edit with clear reasons for legacy .ppt and > 50 MiB decks", async () => {
    const harness: MockSlidesHarness = {
      validateResult: { valid: true, errors: [] },
      onDiscard: vi.fn(),
      onExportPdf: vi.fn(),
      latestProps: null,
    };
    registerMockSlidesEditor(harness);

    const legacy = deckFile("/decks/board-update.ppt", 820_000);
    const view = render(
      <FileViewer
        file={legacy}
        openPaths={[legacy.path]}
        activePath={legacy.path}
        loading={false}
        error={null}
        treeOpen={false}
        onToggleTree={vi.fn()}
        onSelectFile={vi.fn()}
        onCloseFile={vi.fn()}
        canEditFile
        fileVisit={1}
        fileEditOwner="visit-ro"
        onBeginBinaryFileEdit={vi.fn()}
        onSaveBinaryFileEdit={vi.fn()}
        onDiscardBinaryFileEdit={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Edit file" }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    );
    expect(screen.getByRole("button", { name: "Edit file" }).getAttribute("title")).toContain(
      "Legacy .ppt format",
    );

    // Oversize > 50 MiB .pptx is also read-only with clear cap reason.
    const huge = deckFile("/decks/huge.pptx", FIFTY_MIB + 1024);
    view.rerender(
      <FileViewer
        file={huge}
        openPaths={[huge.path]}
        activePath={huge.path}
        loading={false}
        error={null}
        treeOpen={false}
        onToggleTree={vi.fn()}
        onSelectFile={vi.fn()}
        onCloseFile={vi.fn()}
        canEditFile
        fileVisit={2}
        fileEditOwner="visit-ro"
        onBeginBinaryFileEdit={vi.fn()}
        onSaveBinaryFileEdit={vi.fn()}
        onDiscardBinaryFileEdit={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Edit file" }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    );
    expect(screen.getByRole("button", { name: "Edit file" }).getAttribute("title")).toContain(
      "50 MiB",
    );
  });

  it("invalidates open Save confirmation on subsequent dirty edit and never calls writer when re-validation fails", async () => {
    const harness: MockSlidesHarness = {
      validateResult: { valid: true, errors: [] },
      onDiscard: vi.fn(),
      onExportPdf: vi.fn(),
      latestProps: null,
    };
    registerMockSlidesEditor(harness);

    const onBeginBinaryFileEdit = vi.fn(
      async (path: string): Promise<WorkspaceStagedBinaryFileEditBeginResult> => ({
        path,
        editable: true,
        reason: null,
        grant_id: "grant-post-confirm",
        staged_path: "/tmp/staging/grant-post-confirm.pptx",
        size_bytes: 1_400_000,
        sha256: "abc123",
      }),
    );
    const onSaveBinaryFileEdit = vi.fn(
      async (): Promise<WorkspaceFileEditSaveResult> => saveResult(),
    );

    const file = deckFile();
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
        fileEditOwner="visit-post-confirm"
        onBeginBinaryFileEdit={onBeginBinaryFileEdit}
        onSaveBinaryFileEdit={onSaveBinaryFileEdit}
        onDiscardBinaryFileEdit={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() =>
      expect(screen.getByTestId("mock-slides-editor").getAttribute("data-mode")).toBe("edit"),
    );
    expect(harness.latestProps?.saving).toBe(false);

    // Dirty -> Save changes -> validator returns valid -> confirmation opens & seated editor sees saving=true.
    fireEvent.click(screen.getByRole("button", { name: "Make 2 edits" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const editBar = await waitFor(() => {
      const bar = document.querySelector<HTMLElement>(".file-edit-bar")!;
      expect(bar.getAttribute("data-confirming")).toBe("true");
      return bar;
    });
    expect(within(editBar).getByRole("button", { name: "Save file" })).toBeTruthy();
    expect(harness.latestProps?.saving).toBe(true);

    // Report a subsequent dirty edit and switch validator to failure.
    harness.validateResult = { valid: false, errors: ["stage invalid after edit"] };
    fireEvent.click(screen.getByRole("button", { name: "Make 2 edits" }));

    await waitFor(() => {
      expect(editBar.getAttribute("data-confirming")).toBe("false");
    });
    expect(within(editBar).queryByRole("button", { name: "Save file" })).toBeNull();
    expect(harness.latestProps?.saving).toBe(false);
    expect(onSaveBinaryFileEdit).not.toHaveBeenCalled();

    // Re-trigger Save changes -> validator rejects -> writer is NEVER called.
    fireEvent.click(within(editBar).getByRole("button", { name: "Save changes" }));
    await waitFor(() => {
      expect(editBar.getAttribute("data-error")).toBe("true");
    });
    expect(within(editBar).getByText(/stage invalid after edit/)).toBeTruthy();
    expect(onSaveBinaryFileEdit).not.toHaveBeenCalled();
  });

  it("blocks same-tick dirty edit + confirmSave race via revision fence without calling writer", async () => {
    const harness: MockSlidesHarness = {
      validateResult: { valid: true, errors: [] },
      onDiscard: vi.fn(),
      onExportPdf: vi.fn(),
      latestProps: null,
    };
    registerMockSlidesEditor(harness);

    const onBeginBinaryFileEdit = vi.fn(
      async (path: string): Promise<WorkspaceStagedBinaryFileEditBeginResult> => ({
        path,
        editable: true,
        reason: null,
        grant_id: "grant-race",
        staged_path: "/tmp/staging/grant-race.pptx",
        size_bytes: 1_400_000,
        sha256: "race123",
      }),
    );
    const onSaveBinaryFileEdit = vi.fn(
      async (): Promise<WorkspaceFileEditSaveResult> => saveResult(),
    );

    const file = deckFile();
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
        fileEditOwner="visit-race"
        onBeginBinaryFileEdit={onBeginBinaryFileEdit}
        onSaveBinaryFileEdit={onSaveBinaryFileEdit}
        onDiscardBinaryFileEdit={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() =>
      expect(screen.getByTestId("mock-slides-editor").getAttribute("data-mode")).toBe("edit"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Make 2 edits" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const saveFileBtn = await screen.findByRole("button", { name: "Save file" });

    // Switch validator to failure and fire onDirtyChange + confirmSave in the SAME tick.
    harness.validateResult = { valid: false, errors: ["stage invalid after same-tick edit"] };
    await act(async () => {
      harness.latestProps!.onDirtyChange(true, 3);
      fireEvent.click(saveFileBtn);
      await Promise.resolve();
    });

    const editBar = document.querySelector<HTMLElement>(".file-edit-bar")!;
    await waitFor(() => {
      expect(editBar.getAttribute("data-error")).toBe("true");
    });
    expect(editBar.getAttribute("data-confirming")).toBe("false");
    expect(within(editBar).getByText(/stage invalid after same-tick edit/)).toBeTruthy();
    expect(onSaveBinaryFileEdit).not.toHaveBeenCalled();
  });

  it("refuses in-flight validation if dirty edit arrives mid-validate and gates Save & Leave on validation", async () => {
    const deferredValidate = createDeferred<{ valid: boolean; errors: string[] }>();
    const harness: MockSlidesHarness = {
      validateResult: { valid: true, errors: [] },
      validateFn: () => deferredValidate.promise,
      onDiscard: vi.fn(),
      onExportPdf: vi.fn(),
      latestProps: null,
    };
    registerMockSlidesEditor(harness);

    const onBeginBinaryFileEdit = vi.fn(
      async (path: string): Promise<WorkspaceStagedBinaryFileEditBeginResult> => ({
        path,
        editable: true,
        reason: null,
        grant_id: "grant-inflight",
        staged_path: "/tmp/staging/grant-inflight.pptx",
        size_bytes: 1_400_000,
        sha256: "inflight123",
      }),
    );
    const onSaveBinaryFileEdit = vi.fn(
      async (): Promise<WorkspaceFileEditSaveResult> => saveResult(),
    );

    const file = deckFile();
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
        fileEditOwner="visit-inflight"
        onBeginBinaryFileEdit={onBeginBinaryFileEdit}
        onSaveBinaryFileEdit={onSaveBinaryFileEdit}
        onDiscardBinaryFileEdit={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await waitFor(() =>
      expect(screen.getByTestId("mock-slides-editor").getAttribute("data-mode")).toBe("edit"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Make 2 edits" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => {
      expect(harness.latestProps?.saving).toBe(true);
    });

    // A dirty change arrives while async validation is in flight.
    await act(async () => {
      harness.latestProps!.onDirtyChange(true, 3);
      deferredValidate.resolve({ valid: true, errors: [] });
      await Promise.resolve();
    });

    const editBar = document.querySelector<HTMLElement>(".file-edit-bar")!;
    expect(editBar.getAttribute("data-confirming")).toBe("false");
    expect(screen.queryByRole("button", { name: "Save file" })).toBeNull();
    expect(onSaveBinaryFileEdit).not.toHaveBeenCalled();

    // Now test Save & Leave validation gate: switch validateFn back to harness.validateResult (failing).
    harness.validateFn = undefined;
    harness.validateResult = { valid: false, errors: ["stage invalid on leave"] };
    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    expect(screen.getByText("Unsaved changes in q4-lens-launch.pptx")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save & switch to Read" }));

    await waitFor(() => {
      expect(editBar.getAttribute("data-error")).toBe("true");
    });
    expect(within(editBar).getByText(/stage invalid on leave/)).toBeTruthy();
    expect(screen.getByTestId("mock-slides-editor").getAttribute("data-mode")).toBe("edit");
    expect(onSaveBinaryFileEdit).not.toHaveBeenCalled();
  });
});
