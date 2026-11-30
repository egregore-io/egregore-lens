// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import { LensRuntimeProvider, createTestRuntime } from "@/runtime";
import { FileViewer } from "./FileViewer";

afterEach(cleanup);

async function makeTestPdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([612, 792]);
  p1.drawText("Lens PDF Test Page 1", { x: 40, y: 700, size: 16, font });
  const p2 = doc.addPage([612, 792]);
  p2.drawText("Lens PDF Test Page 2", { x: 40, y: 700, size: 16, font });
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
  it("enables Edit for normal PDFs and blocks > 50 MiB PDFs with an explicit cap reason", () => {
    const runtime = createTestRuntime();
    const { rerender } = render(
      <LensRuntimeProvider runtime={runtime}>
        <FileViewer
          {...baseProps}
          file={{
            path: "/repo/contract.pdf",
            contents: "",
            lines: 0,
            tokens: 0,
            size_bytes: 120_000,
            truncated: false,
            binary: true,
          }}
        />
      </LensRuntimeProvider>,
    );

    const editBtn = screen.getByRole("button", { name: "Edit file" });
    expect((editBtn as HTMLButtonElement).disabled).toBe(false);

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

    const oversizeBtn = screen.getByRole("button", { name: "Edit file" });
    expect((oversizeBtn as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/50 MiB binary edit limit/i)).toBeTruthy();
  });

  it("opens PDF Edit mode via beginBinaryFileEdit, shows native tools, honest Whiteout notice, and visual Sign drawer", async () => {
    const bytes = await makeTestPdfBytes();
    const beginBinaryFileEdit = vi.fn().mockResolvedValue({
      path: "/repo/contract.pdf",
      editable: true,
      reason: null,
      grant_id: "grant-pdf-1",
      size_bytes: bytes.byteLength,
      sha256: "abc",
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
        />
      </LensRuntimeProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit file" }));

    await waitFor(() => {
      expect(beginBinaryFileEdit).toHaveBeenCalledWith("/repo/contract.pdf", "7");
      expect(screen.getByRole("toolbar", { name: "PDF editing tools" })).toBeTruthy();
    });

    // Honest Whiteout framing (never called Redact)
    fireEvent.click(screen.getByRole("button", { name: "Whiteout" }));
    expect(screen.getByText(/underlying PDF text is not stripped/i)).toBeTruthy();

    // Visual Sign drawer framing (Visual stamp only, non-X.509)
    fireEvent.click(screen.getByRole("button", { name: "Sign" }));
    expect(screen.getByText(/Visual stamp only \(non-X\.509\)/i)).toBeTruthy();
  });

  it("keeps C39/C40 Review button available in Read mode alongside Read | Edit", () => {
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

    const reviewBtn = screen.getByRole("button", { name: "Review file" });
    fireEvent.click(reviewBtn);
    expect(screen.getByTestId("review-host")).toBeTruthy();
  });
});
