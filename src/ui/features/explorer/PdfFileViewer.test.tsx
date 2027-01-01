// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import { LensRuntimeProvider, createTestRuntime } from "@/runtime";
import { clearRelocatedSnapshots, markSurfaceRelocating } from "@/stores/workbench/explorer";
import { FileViewer } from "./FileViewer";
import { PdfFileViewer } from "./PdfFileViewer";
import {
  WholeScreenOwnerContext,
  WholeScreenRightTarget,
  WholeScreenSlotsProvider,
} from "@/ui/workbench/wholeScreen";
import type { ReviewFile, ReviewMark } from "@/runtime/types/reviews";
import { buildPageViewportGeometry } from "./pdf/pdfDocumentModel";
import { sha256Hex } from "./pdf/pdfSha256";
import type { PdfEditorBridge } from "./pdf/useBinaryPdfEditing";

vi.mock("pdfjs-dist/legacy/build/pdf.worker.mjs?url", () => ({ default: "/pdf.worker.mjs" }));

// jsdom cannot spawn pdf.js's ESM web worker; back pdfjs.getDocument with real @cantoo/pdf-lib parsing.
const pdfjsMockControl: { nextLoadGate: (() => Promise<void>) | null } = {
  nextLoadGate: null,
};

vi.mock("pdfjs-dist/legacy/build/pdf.mjs", async () => {
  const { PDFDocument: PdfLibDoc } = await import("@cantoo/pdf-lib");
  const { buildPageViewportGeometry: buildGeom } = await import("./pdf/pdfDocumentModel");
  return {
    GlobalWorkerOptions: { workerSrc: "" },
    Util: {
      transform: (m1: number[], m2: number[]) => [
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
      ],
    },
    getDocument: ({ data, password }: { data: Uint8Array; password?: string }) => {
      const gate = pdfjsMockControl.nextLoadGate;
      pdfjsMockControl.nextLoadGate = null;
      const promise = (async () => {
        if (gate) {
          await gate();
        }
        const doc = await PdfLibDoc.load(data, {
          ...(password ? { password } : {}),
        });
        const pages = doc.getPages();
        return {
          numPages: pages.length,
          getPage: async (pageNum: number) => {
            const page = pages[pageNum - 1];
            const media = page.getMediaBox();
            const crop = page.getCropBox();
            const viewBox: [number, number, number, number] = [
              Math.max(media.x, crop.x),
              Math.max(media.y, crop.y),
              Math.min(media.x + media.width, crop.x + crop.width),
              Math.min(media.y + media.height, crop.y + crop.height),
            ];
            const pageRotate = page.getRotation().angle;
            return {
              rotate: pageRotate,
              getViewport: ({ scale = 1, rotation = pageRotate }: { scale?: number; rotation?: number }) => {
                const geom = buildGeom(viewBox, rotation);
                const t = geom.transform.map((v) => v * scale);
                return {
                  scale,
                  rotation: geom.rotation,
                  viewBox: geom.viewBox,
                  width: geom.width * scale,
                  height: geom.height * scale,
                  transform: t,
                  convertToViewportPoint: (x: number, y: number) => [
                    t[0] * x + t[2] * y + t[4],
                    t[1] * x + t[3] * y + t[5],
                  ],
                };
              },
              render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
              getAnnotations: async () => [],
              getTextContent: async () => ({ items: [] }),
            };
          },
          destroy: async () => {},
        };
      })();
      return { promise, destroy: async () => {} };
    },
  };
});

afterEach(cleanup);

async function makeTestPdfBytes(pageCount = 2): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pageCount; i += 1) {
    const p = doc.addPage([612, 792]);
    p.drawText(`Lens PDF Test Page ${i}`, { x: 40, y: 700, size: 16, font });
  }
  return new Uint8Array(await doc.save());
}

const baseProps = {
  openPaths: ["/repo/contract.pdf"],
  activePath: "/repo/contract.pdf",
  loading: false,
  error: null,
  treeOpen: false,
  onToggleTree: vi.fn(),
  onSelectFile: vi.fn(),
  onCloseFile: vi.fn(),
  onOpenPath: vi.fn(),
  canEditFile: true,
};

describe("PdfFileViewer + FileViewer binary edit integration", () => {
  it("keeps the inserted PDF page visibly rendered after a Files relayout remount", async () => {
    const surfaceId = "review-pdf-rebind";
    const bytes = await makeTestPdfBytes(2);
    const inserted = await makeTestPdfBytes(1);
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValue({} as CanvasRenderingContext2D);
    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        readBinaryFile: vi.fn().mockResolvedValue(bytes),
      },
    });
    const viewer = (
      <LensRuntimeProvider runtime={runtime}>
        <PdfFileViewer
          surfaceId={surfaceId}
          editable
          file={{
            path: "/repo/contract.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: bytes.byteLength,
            truncated: false,
            binary: true,
          }}
        />
      </LensRuntimeProvider>
    );
    try {
      const first = render(viewer);
      await screen.findByText(/Pages · 2/i);
      const input = first.container.querySelector<HTMLInputElement>('input[type="file"]')!;
      const pick = new File([], "inserted.pdf", { type: "application/pdf" });
      Object.defineProperty(pick, "arrayBuffer", { value: async () => inserted.buffer });
      fireEvent.change(input, { target: { files: [pick] } });
      await screen.findByText(/Pages · 3/i);
      const insertedCanvas = () => screen.getByLabelText("contract.pdf page 2") as HTMLCanvasElement;
      await waitFor(() => expect(insertedCanvas().width).toBeGreaterThan(300));
      const width = insertedCanvas().width;
      markSurfaceRelocating(surfaceId);
      first.unmount();
      render(viewer);
      await screen.findByText(/Pages · 3/i);
      await waitFor(() => expect(insertedCanvas().width).toBe(width));
    } finally {
      cleanup();
      clearRelocatedSnapshots(surfaceId);
      context.mockRestore();
    }
  });

  it("enables editing tools immediately for normal PDFs and blocks > 50 MiB PDFs with an explicit cap reason", async () => {
    const bytes = await makeTestPdfBytes();
    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        readBinaryFile: vi.fn().mockResolvedValue(bytes),
      },
    });
    const { rerender } = render(
      <LensRuntimeProvider runtime={runtime}>
        <FileViewer
          {...baseProps}
          file={{
            path: "/repo/contract.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: bytes.byteLength,
            truncated: false,
            binary: true,
          }}
        />
      </LensRuntimeProvider>,
    );

    expect(screen.queryByRole("button", { name: "Edit file" })).toBeNull();
    await waitFor(() => {
      const highlightBtn = screen.getByRole("button", { name: "Highlight" }) as HTMLButtonElement;
      expect(highlightBtn.disabled).toBe(false);
    });

    rerender(
      <LensRuntimeProvider runtime={runtime}>
        <FileViewer
          {...baseProps}
          file={{
            path: "/repo/contract.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: 60 * 1024 * 1024,
            truncated: false,
            binary: true,
          }}
        />
      </LensRuntimeProvider>,
    );

    const oversizeHighlight = screen.getByRole("button", { name: "Highlight" }) as HTMLButtonElement;
    expect(oversizeHighlight.disabled).toBe(true);
    expect(screen.getByText(/50 MiB binary edit limit/i)).toBeTruthy();
  });

  it("acquires PDF binary edit lock lazily using fileEditOwner (never fileVisit counter) on first mutation, and shows honest tools", async () => {
    const bytes = await makeTestPdfBytes();
    const digest = await sha256Hex(bytes);
    const beginBinaryFileEdit = vi.fn().mockResolvedValue({
      path: "/repo/contract.pdf",
      editable: true,
      reason: null,
      grant_id: "grant-pdf-1",
      size_bytes: bytes.byteLength,
      sha256: digest,
      max_bytes: 50 * 1024 * 1024,
    });
    const readBinaryFile = vi.fn().mockResolvedValue(bytes);

    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        beginBinaryFileEdit,
        readBinaryFile,
      },
    });

    render(
      <LensRuntimeProvider runtime={runtime}>
        <FileViewer
          {...baseProps}
          file={{
            path: "/repo/contract.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: bytes.byteLength,
            truncated: false,
            binary: true,
          }}
          fileVisit={7}
          fileEditOwner="pane-visit-token"
        />
      </LensRuntimeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/Pages · 2/i)).toBeTruthy();
    });
    // Reading/opening a PDF does NOT eagerly lock the file on disk!
    expect(beginBinaryFileEdit).not.toHaveBeenCalled();
    expect(screen.getByRole("toolbar", { name: "PDF editing tools" })).toBeTruthy();

    // Honest Whiteout framing (never called Redact)
    fireEvent.click(screen.getByRole("button", { name: "Whiteout" }));
    expect(screen.getByText(/underlying PDF text is not stripped/i)).toBeTruthy();
    expect(beginBinaryFileEdit).not.toHaveBeenCalled();

    // Visual Sign drawer framing (Visual stamp only, non-X.509)
    fireEvent.click(screen.getByRole("button", { name: "Sign" }));
    expect(screen.getByText(/Visual stamp only \(non-X\.509\)/i)).toBeTruthy();
    expect(beginBinaryFileEdit).not.toHaveBeenCalled();

    // First actual mutation lazily acquires the binary edit session with fileEditOwner
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => {
      expect(beginBinaryFileEdit).toHaveBeenCalledWith("/repo/contract.pdf", "pane-visit-token");
      expect(screen.getByText(/Pages · 3/i)).toBeTruthy();
    });
  });

  it("mounts unified PDF surface without a separate Review file toggle or Read | Edit wall", () => {
    const runtime = createTestRuntime();
    const renderReview = vi.fn(() => <div data-testid="review-host">PDF Review Host</div>);

    render(
      <LensRuntimeProvider runtime={runtime}>
        <FileViewer
          {...baseProps}
          file={{
            path: "/repo/contract.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: 42_000,
            truncated: false,
            binary: true,
          }}
          renderReview={renderReview}
        />
      </LensRuntimeProvider>,
    );

    expect(screen.queryByRole("button", { name: "Review file" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit file" })).toBeNull();
    expect(screen.queryByTestId("review-host")).toBeNull();
    expect(screen.getByRole("toolbar", { name: "PDF editing tools" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /History/i })).toBeTruthy();
    expect(screen.getByLabelText("Ask AI about this PDF")).toBeTruthy();
  });

  it("locks all PDF mutators while a Save is pending", async () => {
    const bytes = await makeTestPdfBytes(2);
    const digest = await sha256Hex(bytes);
    let resolveSave!: (value: {
      path: string;
      status: "saved";
      refusal: null;
      message: null;
      replayed: boolean;
      written: boolean;
      size_bytes: number;
    }) => void;
    const savePromise = new Promise<{
      path: string;
      status: "saved";
      refusal: null;
      message: null;
      replayed: boolean;
      written: boolean;
      size_bytes: number;
    }>((resolve) => {
      resolveSave = resolve;
    });

    const beginBinaryFileEdit = vi.fn().mockResolvedValue({
      path: "/repo/contract.pdf",
      editable: true,
      reason: null,
      grant_id: "grant-lock",
      size_bytes: bytes.byteLength,
      sha256: digest,
      max_bytes: 50 * 1024 * 1024,
    });
    const saveBinaryFileEdit = vi.fn().mockReturnValue(savePromise);
    const readBinaryFile = vi.fn().mockResolvedValue(bytes);

    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        beginBinaryFileEdit,
        readBinaryFile,
        saveBinaryFileEdit,
      },
    });

    render(
      <LensRuntimeProvider runtime={runtime}>
        <FileViewer
          {...baseProps}
          file={{
            path: "/repo/contract.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: bytes.byteLength,
            truncated: false,
            binary: true,
          }}
          fileVisit={3}
          fileEditOwner="pane-lock-owner"
        />
      </LensRuntimeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/Pages · 2/i)).toBeTruthy();
    });

    // Insert a blank page (lazily acquires grant and marks PDF dirty at 3 pages)
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => {
      expect(screen.getByText(/Pages · 3/i)).toBeTruthy();
    });

    // Click Save in the unified toolbar
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(saveBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect((screen.getByRole("button", { name: "Insert blank page" }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: "Undo" }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: "Highlight" }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole("button", { name: "Rotate page 1 90 degrees" }) as HTMLButtonElement).disabled).toBe(true);
    });

    // Attempting to click locked mutators or press Ctrl+Z does not change page count
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    fireEvent.keyDown(screen.getByRole("region", { name: "contract.pdf PDF viewer" }), {
      key: "z",
      ctrlKey: true,
    });
    expect(screen.getByText(/Pages · 3/i)).toBeTruthy();

    await act(async () => {
      resolveSave({
        path: "/repo/contract.pdf",
        status: "saved",
        refusal: null,
        message: null,
        replayed: false,
        written: true,
        size_bytes: bytes.byteLength,
      });
    });

    await waitFor(() => {
      expect((screen.getByRole("button", { name: "Insert blank page" }) as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it("scopes Ctrl+Z keyboard shortcuts strictly to the focused PDF pane when two PDF panes are mounted", async () => {
    const bytesA = await makeTestPdfBytes(2);
    const bytesB = await makeTestPdfBytes(2);
    const readBinaryFile = vi.fn(async (path: string) => (path.includes("alpha") ? bytesA : bytesB));
    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        readBinaryFile,
      },
    });

    render(
      <LensRuntimeProvider runtime={runtime}>
        <div>
          <PdfFileViewer
            editable
            file={{
              path: "/repo/alpha.pdf",
              contents: "",
              lines: 0,
              tokens: 0,
              size_bytes: bytesA.byteLength,
              truncated: false,
              binary: true,
            }}
          />
          <PdfFileViewer
            editable
            file={{
              path: "/repo/beta.pdf",
              contents: "",
              lines: 0,
              tokens: 0,
              size_bytes: bytesB.byteLength,
              truncated: false,
              binary: true,
            }}
          />
        </div>
      </LensRuntimeProvider>,
    );

    const paneA = screen.getByRole("region", { name: "alpha.pdf PDF viewer" });
    const paneB = screen.getByRole("region", { name: "beta.pdf PDF viewer" });

    await waitFor(() => {
      expect(within(paneA).getByText("Pages · 2")).toBeTruthy();
      expect(within(paneB).getByText("Pages · 2")).toBeTruthy();
    });

    // Mutate BOTH panes to 3 pages
    fireEvent.click(within(paneA).getByRole("button", { name: "Insert blank page" }));
    fireEvent.click(within(paneB).getByRole("button", { name: "Insert blank page" }));
    expect(within(paneA).getByText("Pages · 3")).toBeTruthy();
    expect(within(paneB).getByText("Pages · 3")).toBeTruthy();

    // Focus Pane A and press Ctrl+Z -> ONLY Pane A undoes back to 2 pages; Pane B stays at 3!
    paneA.focus();
    fireEvent.keyDown(paneA, { key: "z", ctrlKey: true });

    expect(within(paneA).getByText("Pages · 2")).toBeTruthy();
    expect(within(paneB).getByText("Pages · 3")).toBeTruthy();

    // Even a window-level synthetic Ctrl+Z while Pane B is focused only affects Pane B!
    paneB.focus();
    fireEvent.keyDown(window, { key: "z", ctrlKey: true });

    expect(within(paneA).getByText("Pages · 2")).toBeTruthy();
    expect(within(paneB).getByText("Pages · 2")).toBeTruthy();
  });

  it("exposes verified baseline SHA-256, size, and viewport geometry through the bridge serializer", async () => {
    const bytes = await makeTestPdfBytes(1);
    const digest = await sha256Hex(bytes);
    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        readBinaryFile: vi.fn().mockResolvedValue(bytes),
      },
    });
    let registeredBridge: PdfEditorBridge | null = null;

    render(
      <LensRuntimeProvider runtime={runtime}>
        <PdfFileViewer
          editable
          onRegisterBridge={(bridge) => {
            registeredBridge = bridge;
          }}
          file={{
            path: "/repo/single.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: bytes.byteLength,
            truncated: false,
            binary: true,
          }}
        />
      </LensRuntimeProvider>,
    );

    await waitFor(() => {
      expect(registeredBridge?.getBaseline?.()).toEqual({
        sha256: digest,
        sizeBytes: bytes.byteLength,
        ready: true,
      });
    });

    const serialized = await registeredBridge!.serializeForSave();
    expect(serialized).not.toBeNull();
    expect(serialized?.baselineSha256).toBe(digest);
    expect(serialized?.baselineSizeBytes).toBe(bytes.byteLength);
    expect(buildPageViewportGeometry([0, 0, 612, 792], 0).width).toBe(612);
  });

  it("keeps mutators locked across a delayed post-Save PDF reload so new edits cannot be overwritten", async () => {
    const initialBytes = await makeTestPdfBytes(1);
    const initialDigest = await sha256Hex(initialBytes);
    let currentBytes = initialBytes;
    let grantSeq = 0;

    const beginBinaryFileEdit = vi.fn(async () => {
      grantSeq += 1;
      const digest = await sha256Hex(currentBytes);
      return {
        path: "/repo/delayed.pdf",
        editable: true,
        reason: null,
        grant_id: `grant-${grantSeq}`,
        size_bytes: currentBytes.byteLength,
        sha256: digest,
        max_bytes: 50 * 1024 * 1024,
      };
    });
    const saveBinaryFileEdit = vi.fn(async ({ bytes }: { bytes: Uint8Array }) => {
      currentBytes = bytes.slice();
      return {
        path: "/repo/delayed.pdf",
        status: "saved" as const,
        refusal: null,
        message: null,
        replayed: false,
        written: true,
        size_bytes: bytes.byteLength,
      };
    });
    const runtime = createTestRuntime({
      workspace: {
        ...createTestRuntime().workspace,
        readBinaryFile: vi.fn(async () => currentBytes.slice()),
        beginBinaryFileEdit,
        saveBinaryFileEdit,
      },
    });

    render(
      <LensRuntimeProvider runtime={runtime}>
        <FileViewer
          {...baseProps}
          openPaths={["/repo/delayed.pdf"]}
          activePath="/repo/delayed.pdf"
          fileEditOwner="pane-delayed"
          file={{
            path: "/repo/delayed.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: initialBytes.byteLength,
            truncated: false,
            binary: true,
          }}
        />
      </LensRuntimeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Pages · 1")).toBeTruthy();
    });

    // First edit lazily acquires the binary edit grant and adds a blank page (1 -> 2 pages).
    expect(initialDigest.length).toBe(64);
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => {
      expect(beginBinaryFileEdit).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Pages · 2")).toBeTruthy();
    });

    // Gate the post-save PDF.js reload so save return happens while reload is still pending.
    let releaseReload!: () => void;
    pdfjsMockControl.nextLoadGate = () =>
      new Promise<void>((resolve) => {
        releaseReload = resolve;
      });

    // Click Save in the unified toolbar.
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(saveBinaryFileEdit).toHaveBeenCalledTimes(1);
    });

    // Give microtasks time to settle while the PDF reload is still paused.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Mutators MUST stay locked while the saved-baseline reload is still pending!
    const insertBtnDuringReload = screen.getByRole("button", {
      name: "Insert blank page",
    }) as HTMLButtonElement;
    expect(insertBtnDuringReload.disabled).toBe(true);
    fireEvent.click(insertBtnDuringReload);
    expect(screen.getByText("Pages · 2")).toBeTruthy();

    // Release the delayed reload; once seated, mutators unlock cleanly.
    await act(async () => {
      releaseReload();
    });

    await waitFor(() => {
      expect(
        (screen.getByRole("button", { name: "Insert blank page" }) as HTMLButtonElement).disabled,
      ).toBe(false);
    });
    expect(screen.getByText("Pages · 2")).toBeTruthy();

    // A new edit made after unlock lazily acquires a fresh grant and is preserved cleanly (2 -> 3 pages).
    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => {
      expect(beginBinaryFileEdit).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Pages · 3")).toBeTruthy();
    });
  });

  it("keeps PDF comment pins, drawer jumps, and new non-source comments aligned across insert, reorder, delete, save, and reopen", async () => {
    const initialBytes = await makeTestPdfBytes(3);
    let diskBytes = initialBytes.slice();
    const initialDigest = await sha256Hex(initialBytes);
    const path = "/repo/aligned.pdf";

    let nextThreadNum = 3;
    let marks: ReviewMark[] = [
      {
        number: 1,
        version: 1,
        page: 2,
        rect: [0.15, 0.25, 0.25, 0.05],
        quote: "Page 2 clause",
        key: null,
        sent: true,
        working: false,
        resend: false,
        addressed_version: null,
        kept_version: null,
        agent: null,
        thread: {
          id: "th_mark_1",
          ref: "C-1",
          subject_kind: "file",
          subject_key: path,
          subject: {},
          subject_ref: null,
          project_id: "proj-1",
          title: null,
          state: "open",
          created_at: 1000,
          closed_at: null,
          entry_count: 1,
        },
        entries: [
          {
            id: "en_mark_1",
            ref: "C-1.1",
            thread_id: "th_mark_1",
            number: 1,
            kind: "note",
            author: { type: "user", id: "user-self", label: "Self" },
            source: "local_user",
            relay: null,
            body: "Check page 2 clause.",
            created_at: 1000,
            recipients: [],
          },
        ],
      },
      {
        number: 2,
        version: 1,
        page: 3,
        rect: [0.15, 0.25, 0.25, 0.05],
        quote: "Page 3 appendix",
        key: null,
        sent: true,
        working: false,
        resend: false,
        addressed_version: null,
        kept_version: null,
        agent: null,
        thread: {
          id: "th_mark_2",
          ref: "C-2",
          subject_kind: "file",
          subject_key: path,
          subject: {},
          subject_ref: null,
          project_id: "proj-1",
          title: null,
          state: "open",
          created_at: 1100,
          closed_at: null,
          entry_count: 1,
        },
        entries: [
          {
            id: "en_mark_2",
            ref: "C-2.1",
            thread_id: "th_mark_2",
            number: 1,
            kind: "note",
            author: { type: "user", id: "user-self", label: "Self" },
            source: "local_user",
            relay: null,
            body: "Check page 3 appendix.",
            created_at: 1100,
            recipients: [],
          },
        ],
      },
    ];

    const snapshotReview = (createdThreadId: string | null = null): ReviewFile => ({
      path,
      project_id: "proj-1",
      versions: [
        {
          number: 1,
          hash: initialDigest,
          source_hash: initialDigest,
          author: "You",
          created_at: 1000,
          edits: [],
          texts: {},
          kind: "initial",
          summary: "Initial",
          merged_count: 1,
          updated_at: 1000,
        },
      ],
      marks: [...marks],
      suggestions: [],
      sidecar_error: null,
      file_id: "file-aligned",
      created_thread_id: createdThreadId,
    });

    const noteSpy = vi.fn(async (input: {
      page: number;
      rect: [number, number, number, number];
      key?: string;
      quote?: string;
      body: string;
    }) => {
      const num = nextThreadNum++;
      const threadId = `th_mark_${num}`;
      marks.push({
        number: num,
        version: 1,
        page: input.page,
        rect: input.rect,
        quote: input.quote ?? null,
        key: input.key ?? null,
        sent: false,
        working: false,
        resend: false,
        addressed_version: null,
        kept_version: null,
        agent: null,
        thread: {
          id: threadId,
          ref: `C-${num}`,
          subject_kind: "file",
          subject_key: path,
          subject: {},
          subject_ref: null,
          project_id: "proj-1",
          title: null,
          state: "open",
          created_at: 2000,
          closed_at: null,
          entry_count: 1,
        },
        entries: [
          {
            id: `en_mark_${num}`,
            ref: `C-${num}.1`,
            thread_id: threadId,
            number: 1,
            kind: "note",
            author: { type: "user", id: "user-self", label: "Self" },
            source: "local_user",
            relay: null,
            body: input.body,
            created_at: 2000,
            recipients: [],
          },
        ],
      });
      return snapshotReview(threadId);
    });

    const recordSaveSpy = vi.fn(async (input: {
      markRebinds?: readonly { threadId: string; page: number; key: string | null }[];
    }) => {
      if (input.markRebinds && input.markRebinds.length > 0) {
        const byId = new Map(input.markRebinds.map((item) => [item.threadId, item]));
        marks = marks.map((mark) => {
          const rebind = byId.get(mark.thread.id);
          return rebind ? { ...mark, page: rebind.page, key: rebind.key } : mark;
        });
      }
      return snapshotReview();
    });

    const baseRuntime = createTestRuntime();
    const runtime = createTestRuntime({
      workspace: {
        ...baseRuntime.workspace,
        readBinaryFile: vi.fn(async () => diskBytes.slice()),
        beginBinaryFileEdit: vi.fn(async () => ({
          path,
          editable: true,
          reason: null,
          grant_id: "grant-aligned-1",
          sha256: initialDigest,
          size_bytes: diskBytes.byteLength,
          max_bytes: 64 * 1024 * 1024,
        })),
        saveBinaryFileEdit: vi.fn(async (input: { bytes: Uint8Array }) => {
          diskBytes = input.bytes.slice();
          return {
            path,
            status: "saved" as const,
            refusal: null,
            message: null,
            written: true,
            replayed: false,
            size_bytes: diskBytes.byteLength,
            sha256: initialDigest,
          };
        }),
      },
      comments: {
        ...baseRuntime.comments,
        review: {
          ...baseRuntime.comments.review,
          open: vi.fn(async () => snapshotReview()),
          note: noteSpy,
          recordSave: recordSaveSpy,
        },
      },
    });

    const scrolledPages: string[] = [];
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      const pageNum = this.getAttribute("data-pdf-page-number");
      if (pageNum) scrolledPages.push(pageNum);
    };

    try {
      const renderViewer = () =>
        render(
          <LensRuntimeProvider runtime={runtime}>
            <WholeScreenSlotsProvider>
              <WholeScreenOwnerContext.Provider
                value={{
                  surfaceId: "pdf-pane",
                  wholeScreen: true,
                  ownsLeftRail: false,
                  ownsRightDrawer: true,
                }}
              >
                <PdfFileViewer
                  file={{
                    path,
                    contents: "",
                    lines: 0,
                    tokens: 0,
                    size_bytes: diskBytes.byteLength,
                    truncated: false,
                    binary: true,
                  }}
                  projectId="proj-1"
                  editable={true}
                />
              </WholeScreenOwnerContext.Provider>
              <WholeScreenRightTarget owner="pdf-pane" tabId="comments" shown />
            </WholeScreenSlotsProvider>
          </LensRuntimeProvider>,
        );

      const firstRender = renderViewer();
      const { container } = firstRender;

      await waitFor(() => {
        expect(screen.getByText("Pages · 3")).toBeTruthy();
        expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_mark_1"]')).not.toBeNull();
        expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_mark_2"]')).not.toBeNull();
      });

      // Whole-screen Comments panel in the regular right rail.
      const commentsPanel = container.querySelector<HTMLElement>('[data-whole-screen-right-tab="comments"]')!;
      expect(within(commentsPanel).getByText("Page 2")).toBeTruthy();
      expect(within(commentsPanel).getByText("Page 3")).toBeTruthy();

      // 1. Insert a blank page after page 1 (activePageIdx = 0 -> insertAt = 1):
      //    display order becomes [source:0, blank, source:1, source:2].
      fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
      await waitFor(() => expect(screen.getByText("Pages · 4")).toBeTruthy());

      // Pin for source page 2 mark MUST move to display page 3 (NOT stay on blank page 2).
      expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_mark_1"]')).toBeNull();
      expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_mark_1"]')).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="4"] [data-pdf-mark-pin="th_mark_2"]')).not.toBeNull();
      expect(within(commentsPanel).getByText("Page 3")).toBeTruthy();

      // Clicking the comment in the drawer jumps to display page 3.
      scrolledPages.length = 0;
      fireEvent.click(within(commentsPanel).getByText("Check page 2 clause."));
      expect(scrolledPages).toEqual(["3"]);

      // 2. Create a new comment on the inserted blank page (display page 2):
      //    it must persist with a non-source page key and render its pin ONLY on blank page 2.
      fireEvent.click(screen.getByRole("button", { name: "Select an area" }));
      const blankSheet = container.querySelector<HTMLElement>('[data-pdf-page-number="2"]')!;
      const blankLayer = blankSheet.querySelector<HTMLElement>(".pdf-overlay-layer")!;
      blankLayer.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
      fireEvent.pointerDown(blankLayer, { button: 0, clientX: 40, clientY: 50, pointerId: 1 });
      fireEvent.pointerUp(blankLayer, { button: 0, clientX: 40, clientY: 50, pointerId: 1 });

      const draftCard = await screen.findByRole("dialog", { name: "Note 3" });
      fireEvent.change(within(draftCard).getByLabelText("What should change, and how?"), {
        target: { value: "Blank page note." },
      });
      fireEvent.click(within(draftCard).getByRole("button", { name: "Save" }));

      await waitFor(() => {
        expect(noteSpy).toHaveBeenCalledTimes(1);
        expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_mark_3"]')).not.toBeNull();
      });
      expect(noteSpy.mock.calls[0]?.[0]?.key).toMatch(/^pdf-page:/);
      expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_mark_3"]')).toBeNull();
      expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_mark_1"]')).not.toBeNull();

      // 3. Reorder blank page down past source page 2 (blank -> display 3, source 2 -> display 2):
      //    both pins and drawer page labels swap cleanly.
      fireEvent.click(screen.getByRole("button", { name: "Move page 2 down" }));
      await waitFor(() => {
        expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_mark_1"]')).not.toBeNull();
        expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_mark_3"]')).not.toBeNull();
      });

      // 4. Delete source page 2 (currently at display page 2):
      //    display order becomes [source:0, blank (display 2), source:2 (display 3)].
      fireEvent.click(screen.getByRole("button", { name: "Delete page 2" }));
      await waitFor(() => {
        expect(container.querySelector('[data-pdf-mark-pin="th_mark_1"]')).toBeNull();
        expect(within(commentsPanel).getByText("Page removed")).toBeTruthy();
      });
      scrolledPages.length = 0;
      fireEvent.click(within(commentsPanel).getByText("Check page 2 clause."));
      expect(scrolledPages).toEqual([]);
      expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_mark_3"]')).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_mark_2"]')).not.toBeNull();

      // 5. Move source page 3 up above the blank page:
      //    final saved order is [source:0 (p1), source:2 (p2, th_mark_2), blank (p3, th_mark_3)],
      //    while source:1 (th_mark_1) is deleted.
      fireEvent.click(screen.getByRole("button", { name: "Move page 3 up" }));
      await waitFor(() => {
        expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_mark_2"]')).not.toBeNull();
        expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_mark_3"]')).not.toBeNull();
      });

      // Save the PDF structurally: review.recordSave must receive exact rebinds, and the reloaded
      // baseline (fresh source pages 1..3) must preserve all pins, drawer labels, and jumps.
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => expect(recordSaveSpy).toHaveBeenCalledTimes(1));
      expect(recordSaveSpy.mock.calls[0]?.[0]?.markRebinds).toEqual(
        expect.arrayContaining([
          { threadId: "th_mark_1", page: 2, key: "pdf-page-removed" },
          { threadId: "th_mark_2", page: 2, key: null },
          { threadId: "th_mark_3", page: 3, key: null },
        ]),
      );

      await waitFor(() => {
        expect(container.querySelector('[data-pdf-mark-pin="th_mark_1"]')).toBeNull();
        expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_mark_2"]')).not.toBeNull();
        expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_mark_3"]')).not.toBeNull();
      });
      expect(within(commentsPanel).getByText("Page removed")).toBeTruthy();
      expect(within(commentsPanel).getByText("Page 2")).toBeTruthy();
      expect(within(commentsPanel).getByText("Page 3")).toBeTruthy();

      scrolledPages.length = 0;
      fireEvent.click(within(commentsPanel).getByText("Check page 2 clause."));
      fireEvent.click(within(commentsPanel).getByText("Check page 3 appendix."));
      fireEvent.click(within(commentsPanel).getByText("Blank page note."));
      expect(scrolledPages).toEqual(["2", "3"]);

      // 6. Unmount and reopen a fresh viewer from the saved bytes + persisted review snapshot:
      //    pins, drawer page labels, and jumps must remain exact across reopen.
      firstRender.unmount();
      const reopened = renderViewer();
      await waitFor(() => {
        expect(screen.getByText("Pages · 3")).toBeTruthy();
        expect(reopened.container.querySelector('[data-pdf-mark-pin="th_mark_1"]')).toBeNull();
        expect(reopened.container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_mark_2"]')).not.toBeNull();
        expect(reopened.container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_mark_3"]')).not.toBeNull();
      });
      const reopenedComments = reopened.container.querySelector<HTMLElement>('[data-whole-screen-right-tab="comments"]')!;
      expect(within(reopenedComments).getByText("Page removed")).toBeTruthy();
      expect(within(reopenedComments).getByText("Page 2")).toBeTruthy();
      expect(within(reopenedComments).getByText("Page 3")).toBeTruthy();

      scrolledPages.length = 0;
      fireEvent.click(within(reopenedComments).getByText("Check page 2 clause."));
      fireEvent.click(within(reopenedComments).getByText("Check page 3 appendix."));
      fireEvent.click(within(reopenedComments).getByText("Blank page note."));
      expect(scrolledPages).toEqual(["2", "3"]);
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("persists rebinds from a deferred reorder save when another edit arrives, is discarded, and the PDF reopens", async () => {
    let diskBytes = await makeTestPdfBytes(3);
    const initialDigest = await sha256Hex(diskBytes);
    const path = "/repo/docs/deferred-reorder.pdf";

    let marks: ReviewMark[] = [
      {
        number: 1,
        version: 1,
        page: 2,
        rect: [0.1, 0.2, 0.3, 0.1],
        quote: "Page 2 clause",
        key: null,
        sent: false,
        working: false,
        resend: false,
        addressed_version: null,
        kept_version: null,
        agent: null,
        thread: {
          id: "th_def_1",
          ref: "C-1",
          subject_kind: "file",
          subject_key: path,
          subject: {},
          subject_ref: null,
          project_id: "proj-1",
          title: null,
          state: "open",
          created_at: 1000,
          closed_at: null,
          entry_count: 1,
        },
        entries: [
          {
            id: "en_def_1",
            ref: "C-1.1",
            thread_id: "th_def_1",
            number: 1,
            kind: "note",
            author: { type: "user", id: "user-self", label: "Self" },
            source: "local_user",
            relay: null,
            body: "Clause originally on page 2.",
            created_at: 1000,
            recipients: [],
          },
        ],
      },
      {
        number: 2,
        version: 1,
        page: 3,
        rect: [0.1, 0.3, 0.3, 0.1],
        quote: "Page 3 appendix",
        key: null,
        sent: false,
        working: false,
        resend: false,
        addressed_version: null,
        kept_version: null,
        agent: null,
        thread: {
          id: "th_def_2",
          ref: "C-2",
          subject_kind: "file",
          subject_key: path,
          subject: {},
          subject_ref: null,
          project_id: "proj-1",
          title: null,
          state: "open",
          created_at: 1100,
          closed_at: null,
          entry_count: 1,
        },
        entries: [
          {
            id: "en_def_2",
            ref: "C-2.1",
            thread_id: "th_def_2",
            number: 1,
            kind: "note",
            author: { type: "user", id: "user-self", label: "Self" },
            source: "local_user",
            relay: null,
            body: "Appendix originally on page 3.",
            created_at: 1100,
            recipients: [],
          },
        ],
      },
    ];

    const snapshotReview = (): ReviewFile => ({
      path,
      project_id: "proj-1",
      versions: [
        {
          number: 1,
          hash: initialDigest,
          source_hash: initialDigest,
          author: "You",
          created_at: 1000,
          edits: [],
          texts: {},
          kind: "initial",
          summary: "Initial",
          merged_count: 1,
          updated_at: 1000,
        },
      ],
      marks: [...marks],
      suggestions: [],
      sidecar_error: null,
      file_id: "file-deferred",
      created_thread_id: null,
    });

    const recordSaveSpy = vi.fn(async (input: {
      markRebinds?: readonly { threadId: string; page: number; key: string | null }[];
    }) => {
      if (input.markRebinds && input.markRebinds.length > 0) {
        const byId = new Map(input.markRebinds.map((item) => [item.threadId, item]));
        marks = marks.map((mark) => {
          const rebind = byId.get(mark.thread.id);
          return rebind ? { ...mark, page: rebind.page, key: rebind.key } : mark;
        });
      }
      return snapshotReview();
    });

    const baseRuntime = createTestRuntime();
    const runtime = createTestRuntime({
      workspace: {
        ...baseRuntime.workspace,
        readBinaryFile: vi.fn(async () => diskBytes.slice()),
      },
      comments: {
        ...baseRuntime.comments,
        review: {
          ...baseRuntime.comments.review,
          open: vi.fn(async () => snapshotReview()),
          recordSave: recordSaveSpy,
        },
      },
    });

    let bridge: PdfEditorBridge | null = null;
    const renderViewer = () =>
      render(
        <LensRuntimeProvider runtime={runtime}>
          <WholeScreenSlotsProvider>
            <WholeScreenOwnerContext.Provider
              value={{
                surfaceId: "pdf-deferred",
                wholeScreen: true,
                ownsLeftRail: false,
                ownsRightDrawer: true,
              }}
            >
              <PdfFileViewer
                file={{
                  path,
                  contents: "",
                  lines: 0,
                  tokens: 0,
                  size_bytes: diskBytes.byteLength,
                  truncated: false,
                  binary: true,
                }}
                projectId="proj-1"
                editable={true}
                onRegisterBridge={(next) => {
                  bridge = next;
                }}
              />
            </WholeScreenOwnerContext.Provider>
            <WholeScreenRightTarget owner="pdf-deferred" tabId="comments" shown />
          </WholeScreenSlotsProvider>
        </LensRuntimeProvider>,
      );

    const firstRender = renderViewer();
    const { container } = firstRender;
    await waitFor(() => {
      expect(screen.getByText("Pages · 3")).toBeTruthy();
      expect(bridge).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_def_1"]')).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_def_2"]')).not.toBeNull();
    });

    // 1. Reorder page 2 down so order becomes [src:0 (p1), src:2 (p2, th_def_2), src:1 (p3, th_def_1)].
    fireEvent.click(screen.getByRole("button", { name: "Move page 2 down" }));
    await waitFor(() => {
      expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_def_2"]')).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_def_1"]')).not.toBeNull();
    });

    // 2. Start deferred save: serialize the reordered 3-page PDF, then apply another edit before committing disk write.
    const serialized = await act(async () => bridge!.serializeForSave());
    expect(serialized).not.toBeNull();
    diskBytes = serialized!.bytes.slice();
    const savedSha = await sha256Hex(diskBytes);

    fireEvent.click(screen.getByRole("button", { name: "Insert blank page" }));
    await waitFor(() => expect(screen.getByText("Pages · 4")).toBeTruthy());

    // 3. Deferred disk write finishes with newer edits present: must persist serialized rebinds while keeping 4-page edit.
    await act(async () => {
      await bridge!.commitSavedBaseline(diskBytes, {
        sha256: savedSha,
        snapshotRevision: serialized!.snapshotRevision,
        preserveNewerEdits: true,
      });
    });

    expect(recordSaveSpy).toHaveBeenCalledTimes(1);
    expect(recordSaveSpy.mock.calls[0]?.[0]?.markRebinds).toEqual(
      expect.arrayContaining([
        { threadId: "th_def_1", page: 3, key: null },
        { threadId: "th_def_2", page: 2, key: null },
      ]),
    );
    // Newer unsaved 4-page edit (blank appended after moved page 3) stays alive with its pins aligned.
    expect(screen.getByText("Pages · 4")).toBeTruthy();
    expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_def_2"]')).not.toBeNull();
    expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_def_1"]')).not.toBeNull();

    // 4. Discard the newer edit: reloads the saved 3-page PDF and its persisted rebinds.
    act(() => {
      bridge!.discardToBaseline();
    });
    await waitFor(() => {
      expect(screen.getByText("Pages · 3")).toBeTruthy();
      expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_def_2"]')).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_def_1"]')).not.toBeNull();
    });

    // 5. Unmount and reopen: saved 3-page order and rebound comments remain aligned.
    firstRender.unmount();
    const reopened = renderViewer();
    await waitFor(() => {
      expect(screen.getByText("Pages · 3")).toBeTruthy();
      expect(reopened.container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_def_2"]')).not.toBeNull();
      expect(reopened.container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_def_1"]')).not.toBeNull();
    });
    const commentsPanel = reopened.container.querySelector<HTMLElement>('[data-whole-screen-right-tab="comments"]')!;
    expect(within(commentsPanel).getByText("Page 2")).toBeTruthy();
    expect(within(commentsPanel).getByText("Page 3")).toBeTruthy();
  });

  it("emits reverse mark rebinds when live edits revert during an in-flight reorder save and then save again", async () => {
    let diskBytes = await makeTestPdfBytes(3);
    const initialDigest = await sha256Hex(diskBytes);
    const path = "/repo/docs/revert-resave.pdf";

    let marks: ReviewMark[] = [
      {
        number: 1,
        version: 1,
        page: 2,
        rect: [0.1, 0.2, 0.3, 0.1],
        quote: "Page B clause",
        key: null,
        sent: false,
        working: false,
        resend: false,
        addressed_version: null,
        kept_version: null,
        agent: null,
        thread: {
          id: "th_rev_b",
          ref: "C-1",
          subject_kind: "file",
          subject_key: path,
          subject: {},
          subject_ref: null,
          project_id: "proj-1",
          title: null,
          state: "open",
          created_at: 1000,
          closed_at: null,
          entry_count: 1,
        },
        entries: [
          {
            id: "en_rev_b",
            ref: "C-1.1",
            thread_id: "th_rev_b",
            number: 1,
            kind: "note",
            author: { type: "user", id: "user-self", label: "Self" },
            source: "local_user",
            relay: null,
            body: "Note on B",
            created_at: 1000,
            recipients: [],
          },
        ],
      },
      {
        number: 2,
        version: 1,
        page: 3,
        rect: [0.1, 0.3, 0.3, 0.1],
        quote: "Page C clause",
        key: null,
        sent: false,
        working: false,
        resend: false,
        addressed_version: null,
        kept_version: null,
        agent: null,
        thread: {
          id: "th_rev_c",
          ref: "C-2",
          subject_kind: "file",
          subject_key: path,
          subject: {},
          subject_ref: null,
          project_id: "proj-1",
          title: null,
          state: "open",
          created_at: 1100,
          closed_at: null,
          entry_count: 1,
        },
        entries: [
          {
            id: "en_rev_c",
            ref: "C-2.1",
            thread_id: "th_rev_c",
            number: 1,
            kind: "note",
            author: { type: "user", id: "user-self", label: "Self" },
            source: "local_user",
            relay: null,
            body: "Note on C",
            created_at: 1100,
            recipients: [],
          },
        ],
      },
    ];

    const snapshotReview = (): ReviewFile => ({
      path,
      project_id: "proj-1",
      versions: [
        {
          number: 1,
          hash: initialDigest,
          source_hash: initialDigest,
          author: "You",
          created_at: 1000,
          edits: [],
          texts: {},
          kind: "initial",
          summary: "Initial",
          merged_count: 1,
          updated_at: 1000,
        },
      ],
      marks: [...marks],
      suggestions: [],
      sidecar_error: null,
      file_id: "file-revert-resave",
      created_thread_id: null,
    });

    const recordSaveSpy = vi.fn(async (input: {
      markRebinds?: readonly { threadId: string; page: number; key: string | null }[];
    }) => {
      if (input.markRebinds && input.markRebinds.length > 0) {
        const byId = new Map(input.markRebinds.map((item) => [item.threadId, item]));
        marks = marks.map((mark) => {
          const rebind = byId.get(mark.thread.id);
          return rebind ? { ...mark, page: rebind.page, key: rebind.key } : mark;
        });
      }
      return snapshotReview();
    });

    const baseRuntime = createTestRuntime();
    const runtime = createTestRuntime({
      workspace: {
        ...baseRuntime.workspace,
        readBinaryFile: vi.fn(async () => diskBytes.slice()),
      },
      comments: {
        ...baseRuntime.comments,
        review: {
          ...baseRuntime.comments.review,
          open: vi.fn(async () => snapshotReview()),
          recordSave: recordSaveSpy,
        },
      },
    });

    let bridge: PdfEditorBridge | null = null;
    const renderViewer = () =>
      render(
        <LensRuntimeProvider runtime={runtime}>
          <WholeScreenSlotsProvider>
            <WholeScreenOwnerContext.Provider
              value={{
                surfaceId: "pdf-revert-resave",
                wholeScreen: true,
                ownsLeftRail: false,
                ownsRightDrawer: true,
              }}
            >
              <PdfFileViewer
                file={{
                  path,
                  contents: "",
                  lines: 0,
                  tokens: 0,
                  size_bytes: diskBytes.byteLength,
                  truncated: false,
                  binary: true,
                }}
                projectId="proj-1"
                editable={true}
                onRegisterBridge={(next) => {
                  bridge = next;
                }}
              />
            </WholeScreenOwnerContext.Provider>
            <WholeScreenRightTarget owner="pdf-revert-resave" tabId="comments" shown />
          </WholeScreenSlotsProvider>
        </LensRuntimeProvider>,
      );

    const firstRender = renderViewer();
    const { container } = firstRender;
    await waitFor(() => {
      expect(screen.getByText("Pages · 3")).toBeTruthy();
      expect(bridge).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_rev_b"]')).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_rev_c"]')).not.toBeNull();
    });

    // 1. Reorder [A, B, C] -> [A, C, B] and start Save #1.
    fireEvent.click(screen.getByRole("button", { name: "Move page 2 down" }));
    await waitFor(() => {
      expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_rev_c"]')).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_rev_b"]')).not.toBeNull();
    });
    const firstSave = await act(async () => bridge!.serializeForSave());
    expect(firstSave).not.toBeNull();
    diskBytes = firstSave!.bytes.slice();
    const firstSha = await sha256Hex(diskBytes);

    // 2. While Save #1 is in flight, revert live edits back to [A, B, C].
    fireEvent.click(screen.getByRole("button", { name: "Move page 2 down" }));
    await waitFor(() => {
      expect(container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_rev_b"]')).not.toBeNull();
      expect(container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_rev_c"]')).not.toBeNull();
    });

    // 3. Save #1 finishes on disk: persisted marks are now swapped (B -> 3, C -> 2) while live marks stay at original [A, B, C].
    await act(async () => {
      await bridge!.commitSavedBaseline(diskBytes, {
        sha256: firstSha,
        snapshotRevision: firstSave!.snapshotRevision,
        preserveNewerEdits: true,
      });
    });
    expect(marks.find((m) => m.thread.id === "th_rev_b")?.page).toBe(3);
    expect(marks.find((m) => m.thread.id === "th_rev_c")?.page).toBe(2);

    // 4. Save #2 writes reverted [A, B, C]: must emit reverse rebinds (B -> 2, C -> 3) despite live marks matching original coordinates.
    const secondSave = await act(async () => bridge!.serializeForSave());
    expect(secondSave).not.toBeNull();
    diskBytes = secondSave!.bytes.slice();
    const secondSha = await sha256Hex(diskBytes);
    await act(async () => {
      await bridge!.commitSavedBaseline(diskBytes, {
        sha256: secondSha,
        snapshotRevision: secondSave!.snapshotRevision,
      });
    });

    expect(recordSaveSpy).toHaveBeenCalledTimes(2);
    expect(recordSaveSpy.mock.calls[1]?.[0]?.markRebinds).toEqual(
      expect.arrayContaining([
        { threadId: "th_rev_b", page: 2, key: null },
        { threadId: "th_rev_c", page: 3, key: null },
      ]),
    );
    expect(marks.find((m) => m.thread.id === "th_rev_b")?.page).toBe(2);
    expect(marks.find((m) => m.thread.id === "th_rev_c")?.page).toBe(3);

    // 5. Reopen confirms persisted B -> page 2 and C -> page 3.
    firstRender.unmount();
    const reopened = renderViewer();
    await waitFor(() => {
      expect(screen.getByText("Pages · 3")).toBeTruthy();
      expect(reopened.container.querySelector('[data-pdf-page-number="2"] [data-pdf-mark-pin="th_rev_b"]')).not.toBeNull();
      expect(reopened.container.querySelector('[data-pdf-page-number="3"] [data-pdf-mark-pin="th_rev_c"]')).not.toBeNull();
    });
  });
});
