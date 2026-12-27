import type { SeatedFileEditorProps, WorkspaceFileReadResult } from "@lens/plugin";
import { vi } from "vitest";
import type {
  SlideElement,
  SlideModel,
  SlideOp,
  SlidesApplyOpsResult,
  SlidesBackendInvoke,
  SlidesInspectResult,
  SlidesValidateResult,
} from "./types";

export const FIFTY_MIB = 50 * 1024 * 1024;

export function asInvoke(fn: (...args: never[]) => unknown): SlidesBackendInvoke {
  return fn as unknown as SlidesBackendInvoke;
}

export function makeDeckFile(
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

export function makeSampleSlides(): SlideModel[] {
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

export function cloneSlides(slides: SlideModel[]): SlideModel[] {
  return JSON.parse(JSON.stringify(slides)) as SlideModel[];
}

export function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function createFakeSlidesBackend(initialSlides: SlideModel[] = makeSampleSlides()) {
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

export function makeBaseProps(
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
