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
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceFileReadResult } from "@/lib/types";
import type {
  WorkspaceStagedBinaryFileEditBeginResult,
  WorkspaceBinaryFileEditDiscardResult,
  WorkspaceFileEditSaveResult,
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
  type SeatedFileEditorProps,
} from "@/ui/features/explorer/fileEditorRegistry";
import {
  __resetPluginActivations,
  bundledPluginEntries,
  registerManifestPlugins,
} from "@/plugin/registerManifestPlugins";
import { bundledManifestSource, loadManifests } from "@/plugin/loadManifests";
import { resetSurfaceHeadersForTest } from "@/ui/workbench/frame/surfaceHeader";
import { unregisterExtension } from "@/stores/extensions/extensionHost";
import { SlidesEditor } from "./SlidesEditor";
import slidesPlugin from "./index";
import { clearSlidesViewStateCacheForTest } from "./viewStateCache";
import type {
  SlideElement,
  SlideModel,
  SlideOp,
  SlidesApplyOpsResult,
  SlidesBackendInvoke,
  SlidesInspectResult,
  SlidesValidateResult,
} from "./types";

function asInvoke(fn: (...args: never[]) => unknown): SlidesBackendInvoke {
  return fn as unknown as SlidesBackendInvoke;
}

vi.mock("@/ui/features/explorer/PdfFileViewer", () => ({
  PdfFileViewer: () => null,
}));

const FIFTY_MIB = 50 * 1024 * 1024;

function makeDeckFile(
  path = "/decks/q4-lens-launch.pptx",
  sizeBytes = 1_468_006,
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

function makeSampleSlides(): SlideModel[] {
  return [
    {
      index: 1,
      title: "Native Files & Agent Workbench",
      layout: "Title Slide",
      notes: "Slide 1 opening notes.",
      html: '<div class="slide" data-slide="1"><div data-path="/slide[1]/shape[@id=2]">Native Files &amp; Agent Workbench</div></div>',
      elements: [
        {
          dataPath: "/slide[1]/shape[@id=2]",
          kind: "title",
          name: "Title 1",
          text: "Native Files & Agent Workbench",
          x: 60,
          y: 60,
          width: 820,
          height: 90,
          fontSizePt: 34,
          bold: true,
          italic: false,
          align: "left",
          color: "#FAFAFA",
          geometry: "rect",
          editable: true,
        },
        {
          dataPath: "/slide[1]/picture[@id=9]",
          kind: "picture",
          name: "Hero Graphic",
          text: "",
          x: 60,
          y: 180,
          width: 400,
          height: 220,
          fontSizePt: null,
          bold: null,
          italic: null,
          align: null,
          color: null,
          geometry: null,
          editable: true,
        },
      ],
    },
    {
      index: 2,
      title: "Surgical OOXML Editing",
      layout: "Title and Content",
      notes: "Initial slide 2 speaker notes.",
      html: '<div class="slide" data-slide="2"><div data-path="/slide[2]/shape[@id=2]">Surgical OOXML Editing</div></div>',
      elements: [
        {
          dataPath: "/slide[2]/shape[@id=2]",
          kind: "title",
          name: "Title 2",
          text: "Surgical OOXML Editing",
          x: 60,
          y: 50,
          width: 820,
          height: 80,
          fontSizePt: 26,
          bold: true,
          italic: false,
          align: "left",
          color: "#FAFAFA",
          geometry: "rect",
          editable: true,
        },
        {
          dataPath: "/slide[2]/shape[@id=4]",
          kind: "body",
          name: "Content 2",
          text: "Untouched slides stay 100% lossless.",
          x: 60,
          y: 160,
          width: 720,
          height: 220,
          fontSizePt: 16,
          bold: false,
          italic: false,
          align: "left",
          color: "#D4D4D8",
          geometry: "rect",
          editable: true,
        },
      ],
    },
  ];
}

function cloneSlides(slides: SlideModel[]): SlideModel[] {
  return JSON.parse(JSON.stringify(slides)) as SlideModel[];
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

function createFakeSlidesBackend(initialSlides: SlideModel[] = makeSampleSlides()) {
  let savedSlides = cloneSlides(initialSlides);
  let stagedSlides = cloneSlides(initialSlides);
  let undoStack: SlideModel[][] = [];
  let redoStack: SlideModel[][] = [];
  let nextShapeId = 20;

  let validateResult: SlidesValidateResult = { valid: true, errors: [] };
  const calls: Array<{ verb: string; args: Record<string, unknown> }> = [];

  const reindex = (list: SlideModel[]): SlideModel[] =>
    list.map((sl, idx) => ({
      ...sl,
      index: idx + 1,
    }));

  const findElement = (
    list: SlideModel[],
    dataPath: string,
  ): { slide: SlideModel; element: SlideElement } | null => {
    for (const slide of list) {
      const element = slide.elements.find((el) => el.dataPath === dataPath);
      if (element) return { slide, element };
    }
    return null;
  };

  const applySingleOp = (op: SlideOp) => {
    if (op.op === "set_text") {
      const hit = findElement(stagedSlides, op.dataPath);
      if (hit) {
        hit.element.text = op.text;
        if (hit.element.kind === "title") hit.slide.title = op.text;
      }
      return;
    }
    if (op.op === "set_style") {
      const hit = findElement(stagedSlides, op.dataPath);
      if (hit) {
        if (op.fontSizePt !== undefined) hit.element.fontSizePt = op.fontSizePt;
        if (op.bold !== undefined) hit.element.bold = op.bold;
        if (op.italic !== undefined) hit.element.italic = op.italic;
        if (op.align !== undefined) hit.element.align = op.align;
        if (op.color !== undefined) hit.element.color = op.color;
      }
      return;
    }
    if (op.op === "set_bounds") {
      const hit = findElement(stagedSlides, op.dataPath);
      if (hit) {
        if (op.x !== undefined) hit.element.x = op.x;
        if (op.y !== undefined) hit.element.y = op.y;
        if (op.width !== undefined) hit.element.width = op.width;
        if (op.height !== undefined) hit.element.height = op.height;
      }
      return;
    }
    if (op.op === "add_textbox") {
      const slide = stagedSlides[op.slideIndex - 1];
      if (slide) {
        const id = ++nextShapeId;
        slide.elements.push({
          dataPath: `/slide[${op.slideIndex}]/shape[@id=${id}]`,
          kind: "textbox",
          name: `TextBox ${id}`,
          text: op.text,
          x: op.x ?? 120,
          y: op.y ?? 160,
          width: op.width ?? 320,
          height: op.height ?? 80,
          fontSizePt: 16,
          bold: false,
          italic: false,
          align: "left",
          color: "#FAFAFA",
          geometry: "rect",
          editable: true,
        });
      }
      return;
    }
    if (op.op === "add_shape") {
      const slide = stagedSlides[op.slideIndex - 1];
      if (slide) {
        const id = ++nextShapeId;
        slide.elements.push({
          dataPath: `/slide[${op.slideIndex}]/shape[@id=${id}]`,
          kind: "shape",
          name: `Shape ${id}`,
          text: op.text ?? "",
          x: op.x ?? 160,
          y: op.y ?? 220,
          width: op.width ?? 240,
          height: op.height ?? 110,
          fontSizePt: 14,
          bold: false,
          italic: false,
          align: "center",
          color: "#FAFAFA",
          geometry: op.shapeType ?? "roundRect",
          editable: true,
        });
      }
      return;
    }
    if (op.op === "add_image") {
      const slide = stagedSlides[op.slideIndex - 1];
      if (slide) {
        const id = ++nextShapeId;
        slide.elements.push({
          dataPath: `/slide[${op.slideIndex}]/picture[@id=${id}]`,
          kind: "picture",
          name: op.imagePath,
          text: "",
          x: op.x ?? 140,
          y: op.y ?? 140,
          width: op.width ?? 280,
          height: op.height ?? 200,
          fontSizePt: null,
          bold: null,
          italic: null,
          align: null,
          color: null,
          geometry: null,
          editable: true,
        });
      }
      return;
    }
    if (op.op === "remove_element") {
      for (const slide of stagedSlides) {
        const idx = slide.elements.findIndex((el) => el.dataPath === op.dataPath);
        if (idx >= 0) {
          slide.elements.splice(idx, 1);
          break;
        }
      }
      return;
    }
    if (op.op === "set_notes") {
      const slide = stagedSlides[op.slideIndex - 1];
      if (slide) slide.notes = op.notes;
      return;
    }
    if (op.op === "add_slide") {
      const insertAt = Math.min(stagedSlides.length, Math.max(0, op.afterIndex ?? stagedSlides.length));
      const newNum = insertAt + 1;
      const id = ++nextShapeId;
      stagedSlides.splice(insertAt, 0, {
        index: newNum,
        title: op.title ?? "Untitled Slide",
        layout: op.layout ?? "Title Slide",
        notes: "",
        html: `<div class="slide" data-slide="${newNum}">${op.title ?? "Untitled Slide"}</div>`,
        elements: [
          {
            dataPath: `/slide[${newNum}]/shape[@id=${id}]`,
            kind: "title",
            name: "Title",
            text: op.title ?? "Untitled Slide",
            x: 60,
            y: 60,
            width: 820,
            height: 80,
            fontSizePt: 28,
            bold: true,
            italic: false,
            align: "left",
            color: "#FAFAFA",
            geometry: "rect",
            editable: true,
          },
        ],
      });
      stagedSlides = reindex(stagedSlides);
      return;
    }
    if (op.op === "duplicate_slide") {
      const source = stagedSlides[op.slideIndex - 1];
      if (source) {
        const copy = cloneSlides([source])[0]!;
        copy.title = `${copy.title} (Copy)`;
        stagedSlides.push(copy);
        stagedSlides = reindex(stagedSlides);
      }
      return;
    }
    if (op.op === "move_slide") {
      const from = op.fromIndex - 1;
      const to = op.toIndex - 1;
      if (from >= 0 && from < stagedSlides.length && to >= 0 && to < stagedSlides.length) {
        const [item] = stagedSlides.splice(from, 1);
        if (item) stagedSlides.splice(to, 0, item);
        stagedSlides = reindex(stagedSlides);
      }
      return;
    }
    if (op.op === "delete_slide") {
      if (stagedSlides.length <= 1) throw new Error("Cannot delete the last slide.");
      stagedSlides.splice(op.slideIndex - 1, 1);
      stagedSlides = reindex(stagedSlides);
    }
  };

  const invoke = vi.fn(
    async <T = unknown,>(verb: string, args: Record<string, unknown> = {}): Promise<T> => {
      calls.push({ verb, args });
      if (verb === "inspect") {
        const isStaged = Boolean(args.staged_path);
        const list = isStaged ? stagedSlides : savedSlides;
        const pathStr = String(args.path ?? "/decks/q4-lens-launch.pptx");
        const legacyPpt = pathStr.toLowerCase().endsWith(".ppt");
        const result: SlidesInspectResult = {
          path: pathStr,
          extension: legacyPpt ? ".ppt" : ".pptx",
          sizeBytes: 1_468_006,
          legacyPpt,
          oversize: false,
          officecliAvailable: true,
          officecliVersion: "1.0.87",
          widthPt: 960,
          heightPt: 540,
          widthPx: 1280,
          heightPx: 720,
          aspectRatio: "16:9",
          slideCount: list.length,
          slides: cloneSlides(list),
          canUndo: isStaged && undoStack.length > 0,
          canRedo: isStaged && redoStack.length > 0,
          undoDepth: isStaged ? undoStack.length : 0,
          redoDepth: isStaged ? redoStack.length : 0,
          error: null,
        };
        return result as T;
      }

      if (verb === "apply_ops") {
        const ops = (args.ops as SlideOp[]) ?? [];
        if (ops.length === 1 && ops[0]?.op === "undo") {
          const prev = undoStack.pop();
          if (prev) {
            redoStack.push(cloneSlides(stagedSlides));
            stagedSlides = prev;
          }
        } else if (ops.length === 1 && ops[0]?.op === "redo") {
          const next = redoStack.pop();
          if (next) {
            undoStack.push(cloneSlides(stagedSlides));
            stagedSlides = next;
          }
        } else if (ops.length > 0) {
          undoStack.push(cloneSlides(stagedSlides));
          redoStack = [];
          for (const op of ops) applySingleOp(op);
        }

        const result: SlidesApplyOpsResult = {
          stagedPath: String(args.staged_path ?? ""),
          applied: ops.length,
          widthPt: 960,
          heightPt: 540,
          widthPx: 1280,
          heightPx: 720,
          aspectRatio: "16:9",
          slideCount: stagedSlides.length,
          slides: cloneSlides(stagedSlides),
          canUndo: undoStack.length > 0,
          canRedo: redoStack.length > 0,
          undoDepth: undoStack.length,
          redoDepth: redoStack.length,
        };
        return result as T;
      }

      if (verb === "validate") {
        return { ...validateResult } as T;
      }

      throw new Error(`Unexpected verb: ${verb}`);
    },
  );

  return {
    invoke: asInvoke(invoke),
    invokeMock: invoke,
    calls,
    setValidateResult(next: SlidesValidateResult) {
      validateResult = next;
    },
    resetStagedToSaved() {
      stagedSlides = cloneSlides(savedSlides);
      undoStack = [];
      redoStack = [];
    },
    commitStagedToSaved() {
      savedSlides = cloneSlides(stagedSlides);
      undoStack = [];
      redoStack = [];
    },
    getStagedSlides: () => stagedSlides,
  };
}

function makeBaseProps(
  overrides: Partial<SeatedFileEditorProps> = {},
): SeatedFileEditorProps {
  return {
    file: makeDeckFile(),
    cwd: "/decks",
    visitId: "visit-1",
    mode: "read",
    dirty: false,
    saving: false,
    binarySession: null,
    onDirtyChange: vi.fn(),
    onValidationErrorChange: vi.fn(),
    onEditCapabilityChange: vi.fn(),
    onStatusChange: vi.fn(),
    registerBeforeSaveValidate: vi.fn(),
    registerDiscardHandler: vi.fn(),
    registerExportPdfHandler: vi.fn(),
    onOpenDefault: vi.fn(),
    onRequestModeChange: vi.fn(),
    ...overrides,
  };
}

afterEach(async () => {
  cleanup();
  clearSlidesViewStateCacheForTest();
  resetFileEditorsForTest();
  resetSurfaceHeadersForTest();
  __resetPluginActivations();
  await unregisterExtension("lens.slides");
  delete window.lensElectron;
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("SlidesEditor operational states", () => {
  it("renders loading skeletons with aria-busy, disabled Edit capability, and loading status bar", async () => {
    const deferred = createDeferred<SlidesInspectResult>();
    const invoke = asInvoke(vi.fn(() => deferred.promise));
    const props = makeBaseProps();

    render(<SlidesEditor {...props} invoke={invoke} />);

    const stageStatus = screen.getByRole("status", { name: "Loading presentation" });
    expect(stageStatus.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByTestId("slides-filmstrip-count").textContent).toBe("Slides · …");
    expect(props.onEditCapabilityChange).toHaveBeenCalledWith({
      editable: false,
      disabledReason: "Loading presentation…",
    });
    expect(props.onStatusChange).toHaveBeenCalledWith({
      left: "Rendering via officecli view html…",
      right: "Loading",
    });

    await act(async () => {
      deferred.resolve({
        path: props.file.path,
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
      });
    });

    await waitFor(() =>
      expect(props.onEditCapabilityChange).toHaveBeenLastCalledWith({
        editable: true,
        disabledReason: null,
      }),
    );
  });

  it("renders legacy .ppt read-only banner, Open in app CTA, and disables Edit capability", async () => {
    const props = makeBaseProps({
      file: makeDeckFile("/decks/board-update.ppt", 820_000),
    });
    const invoke = asInvoke(vi.fn(async (): Promise<SlidesInspectResult> => ({
      path: props.file.path,
      extension: ".ppt",
      sizeBytes: 820_000,
      legacyPpt: true,
      oversize: false,
      officecliAvailable: true,
      officecliVersion: "1.0.87",
      widthPt: 960,
      heightPt: 540,
      widthPx: 1280,
      heightPx: 720,
      aspectRatio: "16:9",
      slideCount: 1,
      slides: [makeSampleSlides()[0]!],
      canUndo: false,
      canRedo: false,
      undoDepth: 0,
      redoDepth: 0,
      error: null,
    })));

    render(<SlidesEditor {...props} invoke={invoke} />);

    const banner = await screen.findByTestId("slides-ro-banner");
    expect(banner.textContent).toContain("Legacy binary .ppt format");
    fireEvent.click(within(banner).getByRole("button", { name: "Open in app" }));
    expect(props.onOpenDefault).toHaveBeenCalledTimes(1);
    expect(props.onEditCapabilityChange).toHaveBeenLastCalledWith({
      editable: false,
      disabledReason: "Legacy .ppt is read-only — save as .pptx to edit",
    });
  });

  it("renders oversize > 50 MiB read-only banner and disables Edit capability", async () => {
    const hugeSize = FIFTY_MIB + 2 * 1024 * 1024;
    const props = makeBaseProps({
      file: makeDeckFile("/decks/huge.pptx", hugeSize),
    });
    const invoke = asInvoke(vi.fn(async (): Promise<SlidesInspectResult> => ({
      path: props.file.path,
      extension: ".pptx",
      sizeBytes: hugeSize,
      legacyPpt: false,
      oversize: true,
      officecliAvailable: true,
      officecliVersion: "1.0.87",
      widthPt: 960,
      heightPt: 540,
      widthPx: 1280,
      heightPx: 720,
      aspectRatio: "16:9",
      slideCount: 0,
      slides: [],
      canUndo: false,
      canRedo: false,
      undoDepth: 0,
      redoDepth: 0,
      error: null,
    })));

    render(<SlidesEditor {...props} invoke={invoke} />);

    const banner = await screen.findByTestId("slides-ro-banner");
    expect(banner.textContent).toContain("50 MiB C30 binary edit cap");
    expect(props.onEditCapabilityChange).toHaveBeenLastCalledWith({
      editable: false,
      disabledReason: "Exceeds 50 MiB binary edit cap",
    });
  });

  it("renders officecli unavailable diagnostic banner and disables Edit capability", async () => {
    const props = makeBaseProps();
    const invoke = asInvoke(vi.fn(async (): Promise<SlidesInspectResult> => ({
      path: props.file.path,
      extension: ".pptx",
      sizeBytes: 120_000,
      legacyPpt: false,
      oversize: false,
      officecliAvailable: false,
      officecliVersion: null,
      widthPt: 960,
      heightPt: 540,
      widthPx: 1280,
      heightPx: 720,
      aspectRatio: "16:9",
      slideCount: 0,
      slides: [],
      canUndo: false,
      canRedo: false,
      undoDepth: 0,
      redoDepth: 0,
      error: "officecli binary not found",
    })));

    render(<SlidesEditor {...props} invoke={invoke} />);

    const banner = await screen.findByTestId("slides-ro-banner");
    expect(banner.textContent).toContain("officecli binary unavailable");
    expect(props.onEditCapabilityChange).toHaveBeenLastCalledWith({
      editable: false,
      disabledReason: "officecli binary unavailable",
    });
  });

  it("renders Empty state (0 slides), hides contextual Edit toolbar, and Add first slide switches into Edit & inserts slide", async () => {
    const backend = createFakeSlidesBackend([]);
    const props = makeBaseProps();

    const view = render(<SlidesEditor {...props} invoke={backend.invoke} />);

    const empty = await screen.findByTestId("slides-empty-state");
    expect(empty.textContent).toContain("Empty presentation");
    expect(empty.textContent).toContain("0 slides");
    expect(screen.queryByTestId("slides-edit-toolbar")).toBeNull();

    // Clicking Add first slide in Read mode requests Edit mode.
    fireEvent.click(within(empty).getByRole("button", { name: "Add first slide" }));
    expect(props.onRequestModeChange).toHaveBeenCalledWith("edit");

    // Host grants binary session and flips to Edit mode -> SlidesEditor automatically adds first slide!
    const session: BinaryEditSession = {
      grantId: "grant-empty-1",
      stagedPath: "/tmp/staging/empty.pptx",
      sha256: "abc",
      sizeBytes: 12_000,
    };
    view.rerender(
      <SlidesEditor
        {...props}
        mode="edit"
        binarySession={session}
        invoke={backend.invoke}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId("slides-nav-count").textContent).toBe("1 / 1"),
    );
    expect(screen.getByTestId("slides-edit-toolbar")).toBeTruthy();
  });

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
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await screen.findByTestId("slides-edit-toolbar");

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
});

describe("SlidesEditor Read mode", () => {
  it("supports filmstrip toggle, slide nav, ArrowLeft/ArrowRight (ignored in inputs), zoom, notes drawer, and status bar", async () => {
    const backend = createFakeSlidesBackend();
    const props = makeBaseProps();

    render(<SlidesEditor {...props} invoke={backend.invoke} />);

    await screen.findByTestId("slides-canvas");
    expect(screen.getByTestId("slides-nav-count").textContent).toBe("1 / 2");
    expect(props.onStatusChange).toHaveBeenLastCalledWith({
      left: "PPTX · 16:9 widescreen · 1.4 MiB · officecli v1.0.87 (surgical OOXML)",
      right: "Slide 1 of 2 · Read mode",
    });

    // Toggle filmstrip open and back closed.
    const filmstrip = screen.getByTestId("slides-filmstrip");
    expect(filmstrip.classList.contains("is-collapsed")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Toggle slide filmstrip" }));
    expect(filmstrip.classList.contains("is-collapsed")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Toggle slide filmstrip" }));
    expect(filmstrip.classList.contains("is-collapsed")).toBe(true);

    // ArrowRight advances to Slide 2; ArrowLeft returns to Slide 1.
    fireEvent.keyDown(document, { key: "ArrowRight" });
    expect(screen.getByTestId("slides-nav-count").textContent).toBe("2 / 2");
    expect(props.onStatusChange).toHaveBeenLastCalledWith({
      left: "PPTX · 16:9 widescreen · 1.4 MiB · officecli v1.0.87 (surgical OOXML)",
      right: "Slide 2 of 2 · Read mode",
    });

    // ArrowLeft dispatched from an external INPUT is ignored.
    const externalInput = document.createElement("input");
    document.body.appendChild(externalInput);
    externalInput.focus();
    fireEvent.keyDown(externalInput, { key: "ArrowLeft" });
    expect(screen.getByTestId("slides-nav-count").textContent).toBe("2 / 2");
    externalInput.remove();

    // ArrowLeft outside input returns to Slide 1.
    fireEvent.keyDown(document, { key: "ArrowLeft" });
    expect(screen.getByTestId("slides-nav-count").textContent).toBe("1 / 2");

    // Zoom switching updates canvas data-zoom.
    fireEvent.click(screen.getByRole("button", { name: "125%" }));
    expect(screen.getByTestId("slides-canvas").getAttribute("data-zoom")).toBe("125");

    // Speaker notes drawer is closed by default and toggles cleanly.
    const drawer = screen.getByTestId("slides-notes-drawer");
    expect(drawer.classList.contains("is-open")).toBe(false);
    expect(screen.getByTestId("slides-notes-hint").textContent).toBe("Read-only");
    expect(screen.getByTestId("slides-notes-read").textContent).toBe("Slide 1 opening notes.");
    fireEvent.click(screen.getByRole("button", { name: "Toggle speaker notes" }));
    expect(drawer.classList.contains("is-open")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Toggle speaker notes" }));
    expect(drawer.classList.contains("is-open")).toBe(false);
  });
});

describe("SlidesEditor Edit mode", () => {
  const editSession: BinaryEditSession = {
    grantId: "grant-edit-1",
    stagedPath: "/tmp/staging/edit-1.pptx",
    sha256: "deadbeef",
    sizeBytes: 1_468_006,
  };

  it("handles element selection, inline text edit with live filmstrip update, and flushes pending edit before validate", async () => {
    const backend = createFakeSlidesBackend();
    let registeredValidate: (() => Promise<SlidesValidateResult>) | null = null;
    const props = makeBaseProps({
      mode: "edit",
      binarySession: editSession,
      registerBeforeSaveValidate: vi.fn((fn) => {
        registeredValidate = fn;
      }),
    });

    render(<SlidesEditor {...props} invoke={backend.invoke} />);
    await screen.findByTestId("slides-edit-toolbar");

    // Title element is auto-selected on Slide 1; status bar shows its dataPath.
    const titleBox = document.querySelector<HTMLElement>(
      '.sl-el[data-path="/slide[1]/shape[@id=2]"]',
    )!;
    expect(titleBox.classList.contains("is-selected")).toBe(true);
    expect(props.onStatusChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        right: "Slide 1 of 2 · /slide[1]/shape[@id=2]",
      }),
    );

    // Selecting non-text picture disables formatting controls cleanly.
    const picBox = document.querySelector<HTMLElement>(
      '.sl-el[data-path="/slide[1]/picture[@id=9]"]',
    )!;
    fireEvent.click(picBox);
    expect(
      (screen.getByRole("button", { name: "Bold" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByTestId("slides-font-size").textContent).toBe("—");

    // Click title element to edit inline -> live filmstrip title updates immediately!
    fireEvent.click(titleBox);
    const inlineInput = screen.getByTestId("slides-inline-text-editor") as HTMLTextAreaElement;
    fireEvent.change(inlineInput, { target: { value: "Updated Q4 Launch Title" } });

    const activeThumb = document.querySelector<HTMLElement>(
      ".sl-thumb-row.is-active .sl-thumb-heading",
    )!;
    expect(activeThumb.textContent).toBe("Updated Q4 Launch Title");

    // Calling beforeSaveValidate IMMEDIATELY (before 400ms debounce) MUST flush set_text first!
    expect(registeredValidate).not.toBeNull();
    const valOutcome = await act(async () => registeredValidate!());
    expect(valOutcome).toEqual({ valid: true, errors: [] });

    const applyIdx = backend.calls.findIndex((c) => c.verb === "apply_ops");
    const validateIdx = backend.calls.findIndex((c) => c.verb === "validate");
    expect(applyIdx).toBeGreaterThan(-1);
    expect(validateIdx).toBeGreaterThan(applyIdx);
    expect(backend.calls[applyIdx]?.args.ops).toEqual([
      {
        op: "set_text",
        dataPath: "/slide[1]/shape[@id=2]",
        text: "Updated Q4 Launch Title",
      },
    ]);
  });

  it("applies formatting (fontSize, B, I, align, swatch), inserts Text/Shape/Image, resizes bounds, and deletes elements", async () => {
    const backend = createFakeSlidesBackend();
    const notify = vi.fn();
    window.lensElectron = {
      pickImageFilePath: vi.fn(async () => "/workspace/assets/chart.png"),
    } as unknown as Window["lensElectron"];

    const props = makeBaseProps({
      mode: "edit",
      binarySession: editSession,
    });
    render(<SlidesEditor {...props} invoke={backend.invoke} notify={notify} />);
    await screen.findByTestId("slides-edit-toolbar");

    // Formatting: increase size (34 -> 36), Bold off, Italic on, Align center, Positive swatch.
    fireEvent.click(screen.getByRole("button", { name: "Increase font size" }));
    await waitFor(() => expect(screen.getByTestId("slides-font-size").textContent).toBe("36pt"));

    fireEvent.click(screen.getByRole("button", { name: "Italic" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Italic" }).getAttribute("aria-pressed")).toBe("true"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Align center" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Align center" }).getAttribute("aria-pressed"),
      ).toBe("true"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Positive accent" }));
    await waitFor(() =>
      expect(
        backend.calls.some(
          (c) =>
            c.verb === "apply_ops" &&
            Array.isArray(c.args.ops) &&
            (c.args.ops[0] as { op?: string; color?: string })?.color === "#34D399",
        ),
      ).toBe(true),
    );

    // Resize SE handle drag commits set_bounds.
    const seHandle = document.querySelector<HTMLElement>(
      '.sl-el.is-selected [data-resize-handle="se"]',
    )!;
    fireEvent.mouseDown(seHandle, { clientX: 100, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 160, clientY: 130 });
    fireEvent.mouseUp(window);
    await waitFor(() =>
      expect(
        backend.calls.some(
          (c) =>
            c.verb === "apply_ops" &&
            (c.args.ops as SlideOp[])[0]?.op === "set_bounds",
        ),
      ).toBe(true),
    );

    // Insert + Text, + Shape, + Image.
    fireEvent.click(screen.getByRole("button", { name: "Insert text box" }));
    await waitFor(() =>
      expect(
        backend.calls.some(
          (c) => c.verb === "apply_ops" && (c.args.ops as SlideOp[])[0]?.op === "add_textbox",
        ),
      ).toBe(true),
    );

    fireEvent.click(screen.getByRole("button", { name: "Insert shape" }));
    await waitFor(() =>
      expect(
        backend.calls.some(
          (c) => c.verb === "apply_ops" && (c.args.ops as SlideOp[])[0]?.op === "add_shape",
        ),
      ).toBe(true),
    );

    fireEvent.click(screen.getByRole("button", { name: "Insert image" }));
    await waitFor(() =>
      expect(
        backend.calls.some(
          (c) =>
            c.verb === "apply_ops" &&
            (c.args.ops as SlideOp[])[0]?.op === "add_image" &&
            ((c.args.ops as SlideOp[])[0] as { imagePath?: string }).imagePath ===
              "/workspace/assets/chart.png",
        ),
      ).toBe(true),
    );

    // Delete selected newly-inserted image -> sanitizes selectedDataPath back to title!
    fireEvent.click(screen.getByRole("button", { name: "Delete selected element" }));
    await waitFor(() =>
      expect(props.onStatusChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          right: "Slide 1 of 2 · /slide[1]/shape[@id=2]",
        }),
      ),
    );
  });

  it("supports filmstrip slide add, duplicate, move, delete, and enforces last-slide guard", async () => {
    const backend = createFakeSlidesBackend();
    const props = makeBaseProps({
      mode: "edit",
      binarySession: editSession,
    });
    render(<SlidesEditor {...props} invoke={backend.invoke} />);
    await screen.findByTestId("slides-edit-toolbar");
    fireEvent.click(screen.getByRole("button", { name: "Toggle slide filmstrip" }));

    // Slide 1: Move up is disabled; Move down is enabled.
    expect(
      (screen.getByRole("button", { name: "Move slide up" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Move slide down" }));
    await waitFor(() =>
      expect(screen.getByTestId("slides-nav-count").textContent).toBe("2 / 2"),
    );

    // Add slide -> 3 slides.
    fireEvent.click(screen.getByRole("button", { name: "Add slide" }));
    await waitFor(() =>
      expect(screen.getByTestId("slides-nav-count").textContent).toBe("3 / 3"),
    );

    // Duplicate slide -> 4 slides.
    fireEvent.click(screen.getByRole("button", { name: "Duplicate slide" }));
    await waitFor(() =>
      expect(screen.getByTestId("slides-nav-count").textContent).toBe("4 / 4"),
    );

    // Delete slides down to 1 -> last-slide delete button becomes disabled!
    for (const expectedCount of ["3 / 3", "2 / 2", "1 / 1"]) {
      fireEvent.click(screen.getByRole("button", { name: "Delete slide" }));
      await waitFor(() =>
        expect(screen.getByTestId("slides-nav-count").textContent).toBe(expectedCount),
      );
    }
    expect(
      (screen.getByRole("button", { name: "Delete slide" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("handles focused #notes-input Ctrl+Z/Ctrl+Y DOM sync + focus retention AND sanitizes selectedDataPath after Undo", async () => {
    const backend = createFakeSlidesBackend();
    const props = makeBaseProps({
      mode: "edit",
      binarySession: editSession,
    });
    render(<SlidesEditor {...props} invoke={backend.invoke} />);
    await screen.findByTestId("slides-edit-toolbar");

    // 1. Test post-Undo selectedDataPath sanitization: insert a textbox (auto-selected), then Undo!
    fireEvent.click(screen.getByRole("button", { name: "Insert text box" }));
    await waitFor(() =>
      expect(
        document.querySelectorAll(".sl-el").length,
      ).toBe(3),
    );
    const insertedPath = document
      .querySelector<HTMLElement>(".sl-el.is-selected")
      ?.getAttribute("data-path");
    expect(insertedPath).toMatch(/^\/slide\[1\]\/shape\[@id=\d+\]$/);
    expect(insertedPath).not.toBe("/slide[1]/shape[@id=2]");

    // Undo removes the inserted textbox -> selection MUST sanitize to /slide[1]/shape[@id=2]!
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() =>
      expect(
        document.querySelector<HTMLElement>(".sl-el.is-selected")?.getAttribute("data-path"),
      ).toBe("/slide[1]/shape[@id=2]"),
    );
    expect(props.onStatusChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        right: "Slide 1 of 2 · /slide[1]/shape[@id=2]",
      }),
    );

    // 2. Open Notes drawer, focus #notes-input, type notes, flush on blur, then press Ctrl+Z & Ctrl+Y while focused!
    fireEvent.click(screen.getByRole("button", { name: "Toggle speaker notes" }));
    expect(screen.getByTestId("slides-notes-hint").textContent).toBe(
      "Editable (notesSlide1.xml)",
    );

    const notesInput = document.getElementById("notes-input") as HTMLTextAreaElement;
    notesInput.focus();
    fireEvent.change(notesInput, { target: { value: "Edited speaker notes for demo" } });
    fireEvent.blur(notesInput);

    await waitFor(() =>
      expect(
        backend.calls.some(
          (c) =>
            c.verb === "apply_ops" &&
            (c.args.ops as SlideOp[])[0]?.op === "set_notes",
        ),
      ).toBe(true),
    );

    // Focus #notes-input and trigger Ctrl+Z -> restores original notes AND keeps focus in #notes-input!
    notesInput.focus();
    expect(document.activeElement).toBe(notesInput);
    fireEvent.keyDown(notesInput, { key: "z", ctrlKey: true });

    await waitFor(() =>
      expect(notesInput.value).toBe("Slide 1 opening notes."),
    );
    expect(document.activeElement).toBe(notesInput);

    // Now Ctrl+Shift+Z while still focused -> redoes edited notes AND keeps focus in #notes-input!
    fireEvent.keyDown(notesInput, { key: "z", ctrlKey: true, shiftKey: true });

    await waitFor(() =>
      expect(notesInput.value).toBe("Edited speaker notes for demo"),
    );
    expect(document.activeElement).toBe(notesInput);

    // Undo again and test Ctrl+Y redo as well.
    fireEvent.keyDown(notesInput, { key: "z", ctrlKey: true });
    await waitFor(() => expect(notesInput.value).toBe("Slide 1 opening notes."));
    fireEvent.keyDown(notesInput, { key: "y", ctrlKey: true });
    await waitFor(() => expect(notesInput.value).toBe("Edited speaker notes for demo"));
    expect(document.activeElement).toBe(notesInput);
  });

  it("closes overflow popovers on Escape and shows graceful toasts outside Electron for Image picker and Export PDF", async () => {
    const backend = createFakeSlidesBackend();
    const notify = vi.fn();
    let exportFn: (() => Promise<void> | void) | null = null;
    const props = makeBaseProps({
      mode: "edit",
      binarySession: editSession,
      registerExportPdfHandler: vi.fn((fn) => {
        exportFn = fn;
      }),
    });

    render(<SlidesEditor {...props} invoke={backend.invoke} notify={notify} />);
    await screen.findByTestId("slides-edit-toolbar");

    // Open toolbar overflow popover, then press Escape -> closes cleanly.
    fireEvent.click(screen.getByRole("button", { name: "More formatting options" }));
    expect(screen.getByTestId("slides-toolbar-overflow")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("slides-toolbar-overflow")).toBeNull();

    // Outside Electron: + Image and Export PDF show graceful toasts instead of throwing.
    delete window.lensElectron;
    fireEvent.click(screen.getByRole("button", { name: "Insert image" }));
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith({
        kind: "info",
        message: "Image picker is available in the Lens desktop app.",
      }),
    );

    expect(exportFn).not.toBeNull();
    await act(async () => {
      await exportFn!();
    });
    expect(notify).toHaveBeenCalledWith({
      kind: "info",
      message: "Export PDF is available in the Lens desktop app.",
    });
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
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await screen.findByTestId("slides-edit-toolbar");
    fireEvent.click(screen.getByRole("button", { name: "Toggle slide filmstrip" }));
    fireEvent.click(screen.getByRole("button", { name: "Add slide" }));
    await waitFor(() =>
      expect(screen.getByTestId("slides-nav-count").textContent).toBe("2 / 3"),
    );

    fireEvent.click(screen.getByRole("button", { name: "Discard edits" }));
    await waitFor(() =>
      expect(screen.getByTestId("slides-nav-count").textContent).toBe("2 / 2"),
    );
    expect(screen.getByTestId("slides-editor").getAttribute("data-mode")).toBe("read");
  });

  it("fences stale async inspect responses and preserves staged edits + view state across placement flip remounts", async () => {
    // 1. Stale inspect fencing: slow inspect for deckA resolves AFTER switching to deckB.
    const slowA = createDeferred<SlidesInspectResult>();
    const fastB = createDeferred<SlidesInspectResult>();
    const fencedInvoke = asInvoke(vi.fn((verb: string, args?: Record<string, unknown>) => {
      if (verb === "inspect" && args?.path === "/decks/a.pptx") return slowA.promise;
      return fastB.promise;
    }));

    const propsA = makeBaseProps({ file: makeDeckFile("/decks/a.pptx") });
    const view = render(<SlidesEditor {...propsA} invoke={fencedInvoke} />);

    view.rerender(
      <SlidesEditor
        {...propsA}
        file={makeDeckFile("/decks/b.pptx")}
        invoke={fencedInvoke}
      />,
    );

    await act(async () => {
      fastB.resolve({
        path: "/decks/b.pptx",
        extension: ".pptx",
        sizeBytes: 500_000,
        legacyPpt: false,
        oversize: false,
        officecliAvailable: true,
        officecliVersion: "1.0.87",
        widthPt: 960,
        heightPt: 540,
        widthPx: 1280,
        heightPx: 720,
        aspectRatio: "16:9",
        slideCount: 1,
        slides: [{ ...makeSampleSlides()[0]!, title: "Deck B Winner" }],
        canUndo: false,
        canRedo: false,
        undoDepth: 0,
        redoDepth: 0,
        error: null,
      });
    });
    await waitFor(() => expect(screen.getByText("Deck B Winner")).toBeTruthy());

    // Now stale Deck A resolves — MUST NOT clobber Deck B!
    await act(async () => {
      slowA.resolve({
        path: "/decks/a.pptx",
        extension: ".pptx",
        sizeBytes: 500_000,
        legacyPpt: false,
        oversize: false,
        officecliAvailable: true,
        officecliVersion: "1.0.87",
        widthPt: 960,
        heightPt: 540,
        widthPx: 1280,
        heightPx: 720,
        aspectRatio: "16:9",
        slideCount: 1,
        slides: [{ ...makeSampleSlides()[0]!, title: "Stale Deck A" }],
        canUndo: false,
        canRedo: false,
        undoDepth: 0,
        redoDepth: 0,
        error: null,
      });
    });
    expect(screen.getByText("Deck B Winner")).toBeTruthy();
    expect(screen.queryByText("Stale Deck A")).toBeNull();
    view.unmount();

    // 2. Placement relocation remount with existing binarySession:
    // preserves unsaved staged edits AND slide index / zoom / notes / selectedDataPath!
    const backend = createFakeSlidesBackend();
    const relocateSession: BinaryEditSession = {
      grantId: "grant-reloc-42",
      stagedPath: "/tmp/staging/reloc-42.pptx",
      sha256: "reloc",
      sizeBytes: 1_468_006,
    };
    const relocProps = makeBaseProps({
      mode: "edit",
      binarySession: relocateSession,
    });
    const mount1 = render(<SlidesEditor {...relocProps} invoke={backend.invoke} />);
    await screen.findByTestId("slides-edit-toolbar");

    const trigger = screen.getByRole("button", { name: "Slide controls" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Pin slide tools" }));
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByTestId("slides-editor").dataset.toolsPinned).toBe("true");

    // Navigate to Slide 2, set zoom to 100%, open notes, add a textbox (staged edit).
    fireEvent.click(screen.getByRole("button", { name: "Next slide" }));
    fireEvent.click(screen.getByRole("button", { name: "100%" }));
    fireEvent.click(screen.getByRole("button", { name: "Toggle speaker notes" }));
    fireEvent.click(screen.getByRole("button", { name: "Insert text box" }));
    await waitFor(() => expect(document.querySelectorAll(".sl-el").length).toBe(3));
    const selectedBeforeFlip = document
      .querySelector<HTMLElement>(".sl-el.is-selected")
      ?.getAttribute("data-path");

    // Simulate placement flip unmount + fresh remount with the SAME binarySession.
    mount1.unmount();
    render(<SlidesEditor {...relocProps} invoke={backend.invoke} />);

    await screen.findByTestId("slides-edit-toolbar");
    // Must inspect staged_path with grant_id!
    const lastInspect = [...backend.calls]
      .reverse()
      .find((c) => c.verb === "inspect");
    expect(lastInspect?.args).toEqual(
      expect.objectContaining({
        grant_id: "grant-reloc-42",
        staged_path: "/tmp/staging/reloc-42.pptx",
      }),
    );
    expect(screen.getByTestId("slides-nav-count").textContent).toBe("2 / 2");
    expect(screen.getByTestId("slides-canvas").getAttribute("data-zoom")).toBe("100");
    expect(screen.getByRole("button", { name: "Pin slide tools" }).getAttribute("aria-pressed")).toBe("true");
    // Opening notes must survive remount.
    expect(screen.getByTestId("slides-notes-drawer").classList.contains("is-open")).toBe(true);
    expect(document.querySelectorAll(".sl-el").length).toBe(3);
    expect(
      document.querySelector<HTMLElement>(".sl-el.is-selected")?.getAttribute("data-path"),
    ).toBe(selectedBeforeFlip);
  });
});

describe("lens.slides bundled manifest activation + FileViewer integration", () => {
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
});

describe("Worker hold controls — stage failure retention & export completeness", () => {
  it("blocks Save and Export when Save-triggered apply_ops fails, preserves the draft, and unblocks after retry succeeds", async () => {
    const backend = createFakeSlidesBackend();
    let rejectNextApplyOps = true;
    const controlledInvoke = asInvoke(
      async <T = unknown,>(verb: string, args: Record<string, unknown> = {}): Promise<T> => {
        if (verb === "apply_ops" && rejectNextApplyOps) {
          backend.calls.push({ verb, args });
          throw new Error("officecli write failed");
        }
        return backend.invoke<T>(verb, args);
      },
    );

    let beforeSaveValidate: (() => Promise<{ valid: boolean; errors: string[] }>) | null = null;
    let exportPdfHandler: (() => void | Promise<void>) | null = null;
    const notify = vi.fn();
    const exportSlidesPdf = vi.fn(async () => ({ saved: true, path: "/tmp/out.pdf" }));
    window.lensElectron = { exportSlidesPdf } as unknown as Window["lensElectron"];

    const session: BinaryEditSession = {
      grantId: "grant-hold1a",
      stagedPath: "/tmp/staging/hold1a.pptx",
      sizeBytes: 1_468_006,
      sha256: "abc",
    };

    render(
      <SlidesEditor
        {...makeBaseProps({
          mode: "edit",
          binarySession: session,
          registerBeforeSaveValidate: (fn) => {
            beforeSaveValidate = fn;
          },
          registerExportPdfHandler: (fn) => {
            exportPdfHandler = fn;
          },
        })}
        invoke={controlledInvoke}
        notify={notify}
      />,
    );

    await screen.findByTestId("slides-edit-toolbar");
    expect(beforeSaveValidate).not.toBeNull();

    // Select title element and type a new title without waiting for debounce.
    const titleEl = document.querySelector<HTMLElement>(
      '.sl-el[data-path="/slide[1]/shape[@id=2]"]',
    )!;
    fireEvent.click(titleEl);
    fireEvent.doubleClick(titleEl);
    const editorInput = await screen.findByTestId("slides-inline-text-editor");
    fireEvent.change(editorInput, { target: { value: "Critical New Title" } });

    // Save validation flushes the pending title -> apply_ops rejects!
    const result = await act(async () => beforeSaveValidate!());
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("officecli write failed");
    // Must NOT validate stale staged bytes when staging failed.
    expect(backend.calls.some((c) => c.verb === "validate")).toBe(false);

    // Failed draft stays intact and stage-error banner is visible.
    expect(screen.getByTestId("slides-stage-error-banner")).toBeTruthy();
    expect((screen.getByTestId("slides-inline-text-editor") as HTMLTextAreaElement).value).toBe(
      "Critical New Title",
    );

    // Export PDF is also blocked while staging failure is unresolved.
    await act(async () => exportPdfHandler!());
    expect(exportSlidesPdf).not.toHaveBeenCalled();

    // Retry sync with backend healthy -> stage succeeds, banner clears, and Save validation now passes.
    rejectNextApplyOps = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry sync" }));
    await waitFor(() => {
      expect(screen.queryByTestId("slides-stage-error-banner")).toBeNull();
    });
    expect(backend.getStagedSlides()[0]?.title).toBe("Critical New Title");

    const validAfterRetry = await act(async () => beforeSaveValidate!());
    expect(validAfterRetry).toEqual({ valid: true, errors: [] });
    expect(backend.calls.some((c) => c.verb === "validate")).toBe(true);
  });

  it("carries debounced apply_ops failures forward to block Save/Export until explicitly discarded", async () => {
    vi.useFakeTimers();
    try {
      const backend = createFakeSlidesBackend();
      const controlledInvoke = asInvoke(
        async <T = unknown,>(verb: string, args: Record<string, unknown> = {}): Promise<T> => {
          if (verb === "apply_ops") {
            backend.calls.push({ verb, args });
            throw new Error("disk full during debounced write");
          }
          return backend.invoke<T>(verb, args);
        },
      );

      let beforeSaveValidate: (() => Promise<{ valid: boolean; errors: string[] }>) | null = null;
      let exportPdfHandler: (() => void | Promise<void>) | null = null;
      const exportSlidesPdf = vi.fn(async () => ({ saved: true, path: "/tmp/out.pdf" }));
      window.lensElectron = { exportSlidesPdf } as unknown as Window["lensElectron"];

      const session: BinaryEditSession = {
        grantId: "grant-hold1b",
        stagedPath: "/tmp/staging/hold1b.pptx",
        sizeBytes: 1_468_006,
        sha256: "def",
      };

      render(
        <SlidesEditor
          {...makeBaseProps({
            mode: "edit",
            binarySession: session,
            registerBeforeSaveValidate: (fn) => {
              beforeSaveValidate = fn;
            },
            registerExportPdfHandler: (fn) => {
              exportPdfHandler = fn;
            },
          })}
          invoke={controlledInvoke}
        />,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByTestId("slides-edit-toolbar")).toBeTruthy();

      const titleEl = document.querySelector<HTMLElement>(
        '.sl-el[data-path="/slide[1]/shape[@id=2]"]',
      )!;
      fireEvent.click(titleEl);
      fireEvent.doubleClick(titleEl);
      const editorInput = screen.getByTestId("slides-inline-text-editor");
      fireEvent.change(editorInput, { target: { value: "Debounced Draft" } });

      // Fire the 400ms debounce so apply_ops rejects BEFORE Save is clicked.
      await act(async () => {
        vi.advanceTimersByTime(450);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByTestId("slides-stage-error-banner")).toBeTruthy();
      expect((screen.getByTestId("slides-inline-text-editor") as HTMLTextAreaElement).value).toBe(
        "Debounced Draft",
      );

      // Save validation MUST carry the debounced failure forward and return { valid: false }.
      const blocked = await act(async () => beforeSaveValidate!());
      expect(blocked.valid).toBe(false);
      expect(blocked.errors.join(" ")).toContain("disk full during debounced write");
      expect(backend.calls.some((c) => c.verb === "validate")).toBe(false);

      // Export PDF MUST also stay blocked.
      await act(async () => exportPdfHandler!());
      expect(exportSlidesPdf).not.toHaveBeenCalled();

      // Explicit Discard draft verifies staged bytes via inspect, clears the failed state, and restores Save validation.
      fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.queryByTestId("slides-stage-error-banner")).toBeNull();
      const afterDiscard = await act(async () => beforeSaveValidate!());
      expect(afterDiscard).toEqual({ valid: true, errors: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses Export PDF without claiming success when slide HTML omits images, is truncated, or is missing", async () => {
    const cases: Array<{ label: string; mutate: (slides: SlideModel[]) => void; expectedSubstr: string }> = [
      {
        label: "omitted image marker",
        mutate: (slides) => {
          slides[0].html =
            '<div class="slide" data-slide="1"><img data-image-omitted="oversize"></div>';
          slides[0].htmlComplete = false;
          slides[0].htmlOmittedImages = 1;
        },
        expectedSubstr: "embedded images were omitted",
      },
      {
        label: "truncated slide html",
        mutate: (slides) => {
          slides[1].htmlComplete = false;
          slides[1].htmlTruncated = true;
        },
        expectedSubstr: "preview HTML was truncated",
      },
      {
        label: "empty slide html",
        mutate: (slides) => {
          slides[1].html = "";
        },
        expectedSubstr: "rendered slide HTML is missing",
      },
    ];

    for (const tc of cases) {
      cleanup();
      const slides = makeSampleSlides();
      tc.mutate(slides);
      const backend = createFakeSlidesBackend(slides);
      let exportPdfHandler: (() => void | Promise<void>) | null = null;
      const notify = vi.fn();
      const exportSlidesPdf = vi.fn(async () => ({ saved: true, path: "/tmp/incomplete.pdf" }));
      window.lensElectron = { exportSlidesPdf } as unknown as Window["lensElectron"];

      render(
        <SlidesEditor
          {...makeBaseProps({
            registerExportPdfHandler: (fn) => {
              exportPdfHandler = fn;
            },
          })}
          invoke={backend.invoke}
          notify={notify}
        />,
      );

      await screen.findByTestId("slides-canvas");
      expect(exportPdfHandler).not.toBeNull();

      await act(async () => exportPdfHandler!());

      expect(exportSlidesPdf, tc.label).not.toHaveBeenCalled();
      expect(notify, tc.label).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "error",
          message: expect.stringContaining(tc.expectedSubstr),
        }),
      );
      expect(
        notify.mock.calls.some((call) => call[0]?.kind === "success"),
        tc.label,
      ).toBe(false);
    }
  });

  it("locks unknown-stage close failures against blind retry/local discard/Save/Export until full session discard", async () => {
    const backend = createFakeSlidesBackend();
    let failNextCloseAfterStage = true;
    const controlledInvoke = asInvoke(
      async <T = unknown,>(verb: string, args: Record<string, unknown> = {}): Promise<T> => {
        if (verb === "apply_ops" && failNextCloseAfterStage) {
          failNextCloseAfterStage = false;
          // Mutate the durable staged slides first, then report an unknown close outcome.
          await backend.invoke(verb, args);
          throw new Error(
            "officecli close failed or timed out; staged flush outcome is unknown.",
          );
        }
        return backend.invoke<T>(verb, args);
      },
    );

    let beforeSaveValidate: (() => Promise<{ valid: boolean; errors: string[] }>) | null = null;
    let discardHandler: (() => Promise<void> | void) | null = null;
    let exportPdfHandler: (() => void | Promise<void>) | null = null;
    const onRequestModeChange = vi.fn();
    const notify = vi.fn();
    const exportSlidesPdf = vi.fn(async () => ({ saved: true, path: "/tmp/out.pdf" }));
    window.lensElectron = { exportSlidesPdf } as unknown as Window["lensElectron"];

    const session1: BinaryEditSession = {
      grantId: "grant-unknown-1",
      stagedPath: "/tmp/staging/unknown-1.pptx",
      sizeBytes: 1_468_006,
      sha256: "unk1",
    };

    const view = render(
      <SlidesEditor
        {...makeBaseProps({
          mode: "edit",
          binarySession: session1,
          onRequestModeChange,
          registerBeforeSaveValidate: (fn) => {
            beforeSaveValidate = fn;
          },
          registerDiscardHandler: (fn) => {
            discardHandler = fn;
          },
          registerExportPdfHandler: (fn) => {
            exportPdfHandler = fn;
          },
        })}
        invoke={controlledInvoke}
        notify={notify}
      />,
    );

    await screen.findByTestId("slides-edit-toolbar");
    fireEvent.click(screen.getByRole("button", { name: "Toggle slide filmstrip" }));

    const titleEl = document.querySelector<HTMLElement>(
      '.sl-el[data-path="/slide[1]/shape[@id=2]"]',
    )!;
    fireEvent.click(titleEl);
    fireEvent.doubleClick(titleEl);
    const editorInput = await screen.findByTestId("slides-inline-text-editor");
    fireEvent.change(editorInput, { target: { value: "Rejected But In Stage" } });

    const validation1 = await act(async () => beforeSaveValidate!());
    expect(validation1.valid).toBe(false);
    expect(backend.calls.some((c) => c.verb === "validate")).toBe(false);
    // Verify the rejected title actually landed in the fake durable stage.
    expect(backend.getStagedSlides()[0]?.title).toBe("Rejected But In Stage");

    // Banner must NOT offer blind Retry sync or local-only Discard draft.
    const banner = screen.getByTestId("slides-stage-error-banner");
    expect(banner.getAttribute("data-unknown-stage")).toBe("true");
    expect(within(banner).queryByRole("button", { name: "Retry sync" })).toBeNull();
    expect(within(banner).queryByRole("button", { name: "Discard draft" })).toBeNull();
    const abandonBtn = within(banner).getByRole("button", {
      name: "Discard all & reopen",
    });

    // Clicking "Discard all & reopen" delegates to FileViewer's real Discard flow without unlocking Save locally.
    fireEvent.click(abandonBtn);
    expect(onRequestModeChange).toHaveBeenCalledWith("read");
    const stillBlocked = await act(async () => beforeSaveValidate!());
    expect(stillBlocked.valid).toBe(false);

    // Subsequent mutations (e.g. Add slide / Insert text box) and Export PDF are blocked without touching apply_ops/exportSlidesPdf.
    const applyCountBefore = backend.calls.filter((c) => c.verb === "apply_ops").length;
    const addSlideBtn = screen.getByRole("button", { name: "Add slide" }) as HTMLButtonElement;
    expect(addSlideBtn.disabled).toBe(true);
    fireEvent.click(addSlideBtn);
    const insertBoxBtn = screen.getByRole("button", { name: "Insert text box" }) as HTMLButtonElement;
    expect(insertBoxBtn.disabled).toBe(true);
    fireEvent.click(insertBoxBtn);
    await act(async () => exportPdfHandler!());
    expect(backend.calls.filter((c) => c.verb === "apply_ops").length).toBe(
      applyCountBefore,
    );
    expect(exportSlidesPdf).not.toHaveBeenCalled();

    // After full discard via registerDiscardHandler + reopening with a fresh binarySession, Save works cleanly.
    await act(async () => {
      await discardHandler?.();
      backend.resetStagedToSaved();
    });
    const session2: BinaryEditSession = {
      grantId: "grant-unknown-2",
      stagedPath: "/tmp/staging/unknown-2.pptx",
      sizeBytes: 1_468_006,
      sha256: "unk2",
    };
    view.rerender(
      <SlidesEditor
        {...makeBaseProps({
          mode: "edit",
          binarySession: session2,
          onRequestModeChange,
          registerBeforeSaveValidate: (fn) => {
            beforeSaveValidate = fn;
          },
          registerDiscardHandler: (fn) => {
            discardHandler = fn;
          },
          registerExportPdfHandler: (fn) => {
            exportPdfHandler = fn;
          },
        })}
        invoke={controlledInvoke}
        notify={notify}
      />,
    );

    await waitFor(() => {
      expect(screen.queryByTestId("slides-stage-error-banner")).toBeNull();
    });
    const afterFullDiscard = await act(async () => beforeSaveValidate!());
    expect(afterFullDiscard).toEqual({ valid: true, errors: [] });
  });

  it("transitions to unknown-stage lock when Discard draft inspects staged bytes and detects leaked mutation", async () => {
    const backend = createFakeSlidesBackend();
    let leakAndThrowNext = true;
    const controlledInvoke = asInvoke(
      async <T = unknown,>(verb: string, args: Record<string, unknown> = {}): Promise<T> => {
        if (verb === "apply_ops" && leakAndThrowNext) {
          leakAndThrowNext = false;
          await backend.invoke(verb, args);
          throw new Error("write interrupted");
        }
        return backend.invoke<T>(verb, args);
      },
    );

    let beforeSaveValidate: (() => Promise<{ valid: boolean; errors: string[] }>) | null = null;
    const session: BinaryEditSession = {
      grantId: "grant-leak-1",
      stagedPath: "/tmp/staging/leak-1.pptx",
      sizeBytes: 1_468_006,
      sha256: "leak1",
    };

    render(
      <SlidesEditor
        {...makeBaseProps({
          mode: "edit",
          binarySession: session,
          registerBeforeSaveValidate: (fn) => {
            beforeSaveValidate = fn;
          },
        })}
        invoke={controlledInvoke}
      />,
    );

    await screen.findByTestId("slides-edit-toolbar");

    const titleEl = document.querySelector<HTMLElement>(
      '.sl-el[data-path="/slide[1]/shape[@id=2]"]',
    )!;
    fireEvent.click(titleEl);
    fireEvent.doubleClick(titleEl);
    const editorInput = await screen.findByTestId("slides-inline-text-editor");
    fireEvent.change(editorInput, { target: { value: "Leaked Title Mutation" } });

    const initialBlocked = await act(async () => beforeSaveValidate!());
    expect(initialBlocked.valid).toBe(false);
    expect(backend.getStagedSlides()[0]?.title).toBe("Leaked Title Mutation");

    // Ordinary failure shows "Discard draft"; clicking it inspects staged bytes,
    // detects "Leaked Title Mutation" landed in stage, and refuses to unlock Save.
    fireEvent.click(screen.getByRole("button", { name: "Discard draft" }));
    await waitFor(() => {
      expect(
        screen.getByTestId("slides-stage-error-banner").getAttribute("data-unknown-stage"),
      ).toBe("true");
    });

    const stillBlockedAfterDiscard = await act(async () => beforeSaveValidate!());
    expect(stillBlockedAfterDiscard.valid).toBe(false);
    expect(backend.calls.some((c) => c.verb === "validate")).toBe(false);
  });

  it("refuses Export PDF with specific reasons when SVG images or CSS SVG backgrounds were stripped", async () => {
    const cases: Array<{ label: string; mutate: (slides: SlideModel[]) => void; expectedSubstr: string }> = [
      {
        label: "svg image stripped",
        mutate: (slides) => {
          slides[0]!.html =
            '<div class="slide" data-slide="1"><img data-image-omitted="svg"><span>Text</span></div>';
          slides[0]!.htmlComplete = false;
          slides[0]!.htmlOmittedImages = 1;
          slides[0]!.htmlOmittedReasons = ["svg-image"];
        },
        expectedSubstr: "SVG images were omitted",
      },
      {
        label: "css svg background stripped",
        mutate: (slides) => {
          slides[1]!.html = '<div class="slide" data-slide="2"><span>Text</span></div>';
          slides[1]!.htmlComplete = false;
          slides[1]!.htmlOmittedImages = 1;
          slides[1]!.htmlOmittedReasons = ["css-svg-background"];
        },
        expectedSubstr: "CSS SVG background images were omitted",
      },
    ];

    for (const tc of cases) {
      cleanup();
      const slides = makeSampleSlides();
      tc.mutate(slides);
      const backend = createFakeSlidesBackend(slides);
      let exportPdfHandler: (() => void | Promise<void>) | null = null;
      const notify = vi.fn();
      const exportSlidesPdf = vi.fn(async () => ({ saved: true, path: "/tmp/incomplete.pdf" }));
      window.lensElectron = { exportSlidesPdf } as unknown as Window["lensElectron"];

      render(
        <SlidesEditor
          {...makeBaseProps({
            registerExportPdfHandler: (fn) => {
              exportPdfHandler = fn;
            },
          })}
          invoke={backend.invoke}
          notify={notify}
        />,
      );

      await screen.findByTestId("slides-canvas");
      expect(exportPdfHandler).not.toBeNull();

      await act(async () => exportPdfHandler!());

      expect(exportSlidesPdf, tc.label).not.toHaveBeenCalled();
      expect(notify, tc.label).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "error",
          message: expect.stringContaining(tc.expectedSubstr),
        }),
      );
      expect(
        notify.mock.calls.some((call) => call[0]?.kind === "success"),
        tc.label,
      ).toBe(false);
    }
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
    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));
    await screen.findByTestId("slides-edit-toolbar");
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

  it("preserves un-staged debounced speaker-notes draft across unmount/remount on the same grant and flushes it on Save", async () => {
    clearSlidesViewStateCacheForTest();
    const backend = createFakeSlidesBackend();
    const deck = makeDeckFile("/decks/unstaged-reloc.pptx");
    const onDirtyChange = vi.fn();
    let validateFn: (() => Promise<{ valid: boolean; errors?: readonly string[] }>) | null = null;
    const binarySession: BinaryEditSession = {
      grantId: "grant-unstaged-1",
      stagedPath: "/tmp/staging/grant-unstaged-1.pptx",
      sha256: "sha-unstaged-1",
      sizeBytes: deck.size_bytes,
    };

    const renderEditor = () =>
      render(
        <SlidesEditor
          file={deck}
          visitId="visit-unstaged"
          mode="edit"
          dirty={false}
          saving={false}
          binarySession={binarySession}
          onDirtyChange={onDirtyChange}
          onValidationErrorChange={vi.fn()}
          onEditCapabilityChange={vi.fn()}
          onStatusChange={vi.fn()}
          registerBeforeSaveValidate={(fn) => {
            validateFn = fn;
          }}
          registerDiscardHandler={vi.fn()}
          registerExportPdfHandler={vi.fn()}
          onOpenDefault={vi.fn()}
          onRequestModeChange={vi.fn()}
          invoke={backend.invoke}
        />,
      );

    const mount1 = renderEditor();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Notes/i })).toBeTruthy();
    });
    // Open speaker notes drawer and type WITHOUT waiting for the 400ms debounce to flush.
    fireEvent.click(screen.getByRole("button", { name: /Notes/i }));
    const notesArea = await screen.findByLabelText("Speaker notes");
    fireEvent.change(notesArea, {
      target: { value: "Unstaged note typed right before tab hide" },
    });
    expect(backend.calls.filter((c) => c.verb === "apply_ops")).toHaveLength(0);

    // Unmount immediately (simulates pair/swap/float-dock hiding the pane before debounce fires).
    mount1.unmount();
    expect(backend.calls.filter((c) => c.verb === "apply_ops")).toHaveLength(0);

    // Remount on the same grant: typed notes draft & dirty state MUST still be present!
    onDirtyChange.mockClear();
    const mount2 = renderEditor();
    const restoredNotes = (await screen.findByLabelText("Speaker notes")) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(restoredNotes.value).toBe("Unstaged note typed right before tab hide");
    });
    await waitFor(() => {
      expect(onDirtyChange).toHaveBeenCalledWith(true, expect.any(Number));
    });

    // Save validation flushes the restored un-staged draft cleanly into staged OOXML.
    expect(validateFn).toBeTypeOf("function");
    await act(async () => {
      const res = await validateFn!();
      expect(res.valid).toBe(true);
    });
    expect(backend.getStagedSlides()[0]?.notes).toBe(
      "Unstaged note typed right before tab hide",
    );
    mount2.unmount();
  });

  it.each(["ready", "inspecting", "host Save while inspecting"] as const)("acknowledges an already-staged blur draft on remount (%s)", async (phase) => {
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
    let validateFn: (() => Promise<{ valid: boolean; errors?: readonly string[] }>) | null = null;
    const binarySession: BinaryEditSession = {
      grantId: "grant-blur-race",
      stagedPath: "/tmp/staging/grant-blur-race.pptx",
      sha256: "sha-blur-race",
      sizeBytes: deck.size_bytes,
    };

    const renderEditor = () =>
      render(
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
          registerBeforeSaveValidate={(fn) => {
            validateFn = fn;
          }}
          registerDiscardHandler={vi.fn()}
          registerExportPdfHandler={vi.fn()}
          onOpenDefault={vi.fn()}
          onRequestModeChange={vi.fn()}
          invoke={gatedInvoke}
        />,
      );

    // 1. Open notes, type a draft, then blur so staging dispatches while pane unmounts.
    const mount1 = renderEditor();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Notes/i })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: /Notes/i }));
    const notesArea = await screen.findByLabelText("Speaker notes");
    fireEvent.change(notesArea, {
      target: { value: "Staged during hide" },
    });
    // Trigger blur (starts staging), wait until apply_ops is in flight, then unmount before it resolves.
    fireEvent.blur(notesArea);
    await waitFor(() => expect(applyDispatched).toBe(true));
    mount1.unmount();
    // Release the in-flight blur stage so it lands on the backend while hidden.
    await act(async () => {
      releaseApply();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(backend.getStagedSlides()[0]?.notes).toBe("Staged during hide");
    });
    const applyCountAfterBlur = backend.calls.filter((c) => c.verb === "apply_ops").length;
    expect(applyCountAfterBlur).toBe(1);

    // 2. Remount on the same grant: inspect reconciles the cached draft against the
    //    already-staged slide notes instead of scheduling a duplicate restage.
    holdInspect = phase !== "ready";
    if (phase === "host Save while inspecting") {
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
      return;
    }
    const mount2 = renderEditor();
    if (holdInspect) {
      await waitFor(() => {
        expect(releaseInspect).toBeTypeOf("function");
        expect(validateFn).toBeTypeOf("function");
      });
      let pendingValidation!: Promise<{ valid: boolean; errors?: readonly string[] }>;
      await act(async () => {
        pendingValidation = validateFn!();
      });
      await act(async () => {
        releaseInspect();
        await pendingValidation;
      });
      expect(backend.calls.filter((c) => c.verb === "apply_ops")).toHaveLength(1);
    }
    const restoredNotes = (await screen.findByLabelText("Speaker notes")) as HTMLTextAreaElement;
    await waitFor(() => {
      expect(restoredNotes.value).toBe("Staged during hide");
    });
    // Undo reverts the staged note back to the original value.
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => {
      expect(backend.getStagedSlides()[0]?.notes).toBe("Slide 1 opening notes.");
    });
    const applyCountAfterUndo = backend.calls.filter((c) => c.verb === "apply_ops").length;

    // Save validation must NOT restage the undone blur draft!
    expect(validateFn).toBeTypeOf("function");
    await act(async () => {
      const res = await validateFn!();
      expect(res.valid).toBe(true);
    });
    expect(backend.getStagedSlides()[0]?.notes).toBe("Slide 1 opening notes.");
    expect(backend.calls.filter((c) => c.verb === "apply_ops")).toHaveLength(applyCountAfterUndo);
    expect(
      backend.calls.filter(
        (c) => c.verb === "apply_ops" && JSON.stringify(c.args).includes("set_notes"),
      ),
    ).toHaveLength(1);
    mount2.unmount();
  });

  it("refuses Save validation when edit-mode inspect fails after a prior Read-mode deck", async () => {
    clearSlidesViewStateCacheForTest();
    const backend = createFakeSlidesBackend();
    const deck = makeDeckFile("/tmp/project/stale-inspect-deck.pptx");
    const binarySession: BinaryEditSession = {
      grantId: "g-stale-inspect",
      stagedPath: "/tmp/staged/stale-inspect.pptx",
      sha256: "abc123",
      sizeBytes: deck.size_bytes,
    };

    const failingEditInvoke = asInvoke((async (verb: string, args: Record<string, unknown> = {}) => {
      if (verb === "inspect" && args.grant_id) {
        throw new Error("staged deck inspect failed");
      }
      return backend.invoke(verb, args);
    }) as (...args: never[]) => unknown);

    let validateFn: (() => Promise<{ valid: boolean; errors?: readonly string[] }>) | null = null;
    const baseProps: SeatedFileEditorProps = {
      file: deck,
      cwd: "/tmp/project",
      visitId: "visit-stale-inspect",
      mode: "read",
      binarySession: null,
      dirty: false,
      saving: false,
      onDirtyChange: vi.fn(),
      onValidationErrorChange: vi.fn(),
      onEditCapabilityChange: vi.fn(),
      onStatusChange: vi.fn(),
      registerBeforeSaveValidate: (fn) => {
        validateFn = fn;
      },
      registerDiscardHandler: vi.fn(),
      registerExportPdfHandler: vi.fn(),
      onOpenDefault: vi.fn(),
      onRequestModeChange: vi.fn(),
    };

    // 1. Mount in Read mode so deckRef.current is populated.
    const view = render(<SlidesEditor {...baseProps} invoke={failingEditInvoke} />);
    await screen.findByTestId("slides-canvas");

    // 2. Transition into Edit mode where inspect rejects; Save validation must fail closed
    //    instead of reusing the stale Read-mode deckRef.
    view.rerender(
      <SlidesEditor
        {...baseProps}
        mode="edit"
        binarySession={binarySession}
        dirty
        invoke={failingEditInvoke}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText(/staged deck inspect failed/i)).toBeTruthy();
      expect(validateFn).toBeTypeOf("function");
    });

    const outcome = await validateFn!();
    expect(outcome.valid).toBe(false);
    expect(outcome.errors?.[0]).toMatch(/still loading or failed to inspect/i);
    expect(backend.calls.filter((c) => c.verb === "validate")).toHaveLength(0);
    view.unmount();
  });

  it("real plugin activation preserves non-error PDF/image feedback locally while routing errors to ctx.fail", async () => {
    clearSlidesViewStateCacheForTest();
    const backend = createFakeSlidesBackend();
    const deck = makeDeckFile("/tmp/project/activated-feedback.pptx");
    const fail = vi.fn();
    let BoundEditor: ComponentType<SeatedFileEditorProps> | null = null;
    slidesPlugin.activate({
      backend: { invoke: backend.invoke },
      fail,
      fileEditors: {
        bind: (id: string, renderComp: ComponentType<SeatedFileEditorProps>) => {
          if (id === "slides") BoundEditor = renderComp;
        },
      },
    } as never);
    expect(BoundEditor).toBeTruthy();

    let exportPdf: (() => void | Promise<void>) | null = null;
    const prevElectron = window.lensElectron;
    delete window.lensElectron;
    const binarySession: BinaryEditSession = {
      grantId: "g-activated-feedback",
      stagedPath: "/tmp/staged/activated-feedback.pptx",
      sha256: "abc123",
      sizeBytes: deck.size_bytes,
    };

    try {
      const Editor = BoundEditor!;
      const baseProps: SeatedFileEditorProps = {
        file: deck,
        cwd: "/tmp/project",
        visitId: "visit-activated-feedback",
        mode: "edit",
        binarySession,
        dirty: false,
        saving: false,
        onDirtyChange: vi.fn(),
        onValidationErrorChange: vi.fn(),
        onEditCapabilityChange: vi.fn(),
        onStatusChange: vi.fn(),
        registerBeforeSaveValidate: vi.fn(),
        registerDiscardHandler: vi.fn(),
        registerExportPdfHandler: (fn) => {
          exportPdf = fn;
        },
        onOpenDefault: vi.fn(),
        onRequestModeChange: vi.fn(),
      };

      const view = render(<Editor {...baseProps} />);
      await screen.findByTestId("slides-canvas");
      await waitFor(() => expect(exportPdf).toBeTypeOf("function"));

      // 1. Desktop-unavailable Export PDF surfaces info notice locally without calling ctx.fail.
      await act(async () => {
        await exportPdf!();
      });
      const pdfUnavailable = await screen.findByTestId("slides-notice-banner");
      expect(pdfUnavailable.getAttribute("data-notice-kind")).toBe("info");
      expect(pdfUnavailable.textContent).toContain("Export PDF is available in the Lens desktop app.");
      expect(fail).not.toHaveBeenCalled();

      // 2. Successful PDF export surfaces success + output path locally without calling ctx.fail.
      window.lensElectron = {
        exportSlidesPdf: vi.fn(async () => ({ saved: true, path: "/tmp/q4-deck.pdf" })),
      } as never;
      await act(async () => {
        await exportPdf!();
      });
      const pdfSuccess = await screen.findByTestId("slides-notice-banner");
      expect(pdfSuccess.getAttribute("data-notice-kind")).toBe("success");
      expect(pdfSuccess.textContent).toContain("Exported PDF to /tmp/q4-deck.pdf");
      expect(fail).not.toHaveBeenCalled();

      // 3. Desktop-unavailable Image picker surfaces info notice locally without calling ctx.fail.
      const insertImageBtn = screen.getByRole("button", { name: /Image/i });
      fireEvent.click(insertImageBtn);
      const imageUnavailable = await screen.findByTestId("slides-notice-banner");
      expect(imageUnavailable.getAttribute("data-notice-kind")).toBe("info");
      expect(imageUnavailable.textContent).toContain("Image picker is available in the Lens desktop app.");
      expect(fail).not.toHaveBeenCalled();

      // 4. Real Export PDF failure routes through ctx.fail.
      const diskErr = new Error("disk full");
      window.lensElectron = {
        exportSlidesPdf: vi.fn(async () => {
          throw diskErr;
        }),
      } as never;
      await act(async () => {
        await exportPdf!();
      });
      expect(fail).toHaveBeenCalledWith("export_pdf", diskErr);

      // 5. Delayed Export PDF response from deck A NEVER surfaces a stale notice on deck B.
      let resolveDelayedExport!: (val: { saved: true; path: string }) => void;
      const delayedExport = new Promise<{ saved: true; path: string }>((resolve) => {
        resolveDelayedExport = resolve;
      });
      const delayedExportSpy = vi.fn(() => delayedExport);
      window.lensElectron = {
        exportSlidesPdf: delayedExportSpy,
      } as never;
      let exportPromise!: Promise<void>;
      act(() => {
        exportPromise = Promise.resolve(exportPdf!());
      });
      await waitFor(() => expect(delayedExportSpy).toHaveBeenCalledTimes(1));
      const deckB = {
        ...deck,
        name: "deck-b.pptx",
        path: "/tmp/project/deck-b.pptx",
      };
      const sessionB = {
        ...binarySession,
        grantId: "grant-deck-b",
        stagedPath: "/tmp/stage/deck-b.pptx",
      };
      view.rerender(<Editor {...baseProps} file={deckB} visitId="visit-deck-b" binarySession={sessionB} />);
      await waitFor(() => expect(screen.queryByTestId("slides-notice-banner")).toBeNull());
      await act(async () => {
        resolveDelayedExport({ saved: true, path: "/tmp/deck-a-late.pdf" });
        await exportPromise;
      });
      expect(screen.queryByTestId("slides-notice-banner")).toBeNull();

      view.unmount();
    } finally {
      window.lensElectron = prevElectron;
    }
  });
});
