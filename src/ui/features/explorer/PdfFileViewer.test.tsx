// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import { LensRuntimeProvider, createTestRuntime } from "@/runtime";
import { clearRelocatedSnapshots, markSurfaceRelocating } from "@/stores/workbench/explorer";
import { FileViewer } from "./FileViewer";
import { PdfFileViewer } from "./PdfFileViewer";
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

describe("PdfFileViewer + FileViewer binary edit integration (T-584)", () => {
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
});
