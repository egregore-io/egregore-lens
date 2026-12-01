// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { PdfFileViewer } from "./PdfFileViewer";

const mocks = vi.hoisted(() => ({
  getDocument: vi.fn(),
}));

vi.mock("pdfjs-dist/legacy/build/pdf.worker.mjs?url", () => ({
  default: "/pdf.worker.mjs",
}));

vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({
  GlobalWorkerOptions: { workerSrc: "" },
  getDocument: mocks.getDocument,
}));

function makeFakePdf(numPages = 2) {
  const renderCancel = vi.fn();
  const pageCleanup = vi.fn();
  const docDestroy = vi.fn().mockResolvedValue(undefined);
  const taskDestroy = vi.fn().mockResolvedValue(undefined);
  const page = {
    getViewport: vi.fn(() => ({ width: 200, height: 300 })),
    render: vi.fn(() => ({
      cancel: renderCancel,
      promise: Promise.resolve(),
    })),
    cleanup: pageCleanup,
  };
  const pdf = {
    numPages,
    getPage: vi.fn().mockResolvedValue(page),
    destroy: docDestroy,
  };
  const task = {
    promise: Promise.resolve(pdf),
    destroy: taskDestroy,
  };
  return { task, pdf, page, renderCancel, pageCleanup, docDestroy, taskDestroy };
}

describe("PdfFileViewer T-610 cleanup", () => {
  beforeEach(() => {
    mocks.getDocument.mockReset();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      {} as CanvasRenderingContext2D,
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("calls page.cleanup(), pdf.destroy(), and loadingTask.destroy() on unmount and file switch", async () => {
    const first = makeFakePdf(3);
    const second = makeFakePdf(5);
    mocks.getDocument
      .mockReturnValueOnce(first.task)
      .mockReturnValueOnce(second.task);

    const runtime = createTestRuntime({
      artifacts: {
        artifactUrlForPath: vi.fn(async (_scope, filePath) => `http://test/${filePath}`),
      } as never,
    });

    const view = render(
      <LensRuntimeProvider runtime={runtime}>
        <PdfFileViewer file={{ path: "a.pdf", size: 100 } as never} />
      </LensRuntimeProvider>,
    );

    await waitFor(() => expect(view.getByText("1 / 3")).toBeTruthy());
    await waitFor(() => expect(first.pageCleanup).toHaveBeenCalled());
    expect(first.docDestroy).not.toHaveBeenCalled();

    view.rerender(
      <LensRuntimeProvider runtime={runtime}>
        <PdfFileViewer file={{ path: "b.pdf", size: 200 } as never} />
      </LensRuntimeProvider>,
    );

    await waitFor(() => expect(view.getByText("1 / 5")).toBeTruthy());
    expect(first.docDestroy).toHaveBeenCalledTimes(1);
    expect(first.taskDestroy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(second.pageCleanup).toHaveBeenCalled());

    view.unmount();
    expect(second.docDestroy).toHaveBeenCalledTimes(1);
    expect(second.taskDestroy).toHaveBeenCalledTimes(1);
  });

  it("destroys a PDF document that resolves after unmount", async () => {
    let resolvePdf!: (pdf: unknown) => void;
    const docDestroy = vi.fn().mockResolvedValue(undefined);
    const taskDestroy = vi.fn().mockResolvedValue(undefined);
    mocks.getDocument.mockReturnValue({
      promise: new Promise((resolve) => {
        resolvePdf = resolve;
      }),
      destroy: taskDestroy,
    });

    const runtime = createTestRuntime({
      artifacts: {
        artifactUrlForPath: vi.fn(async (_scope, filePath) => `http://test/${filePath}`),
      } as never,
    });

    const view = render(
      <LensRuntimeProvider runtime={runtime}>
        <PdfFileViewer file={{ path: "slow.pdf", size: 100 } as never} />
      </LensRuntimeProvider>,
    );

    await waitFor(() => expect(mocks.getDocument).toHaveBeenCalledTimes(1));
    view.unmount();
    expect(taskDestroy).toHaveBeenCalledTimes(1);

    resolvePdf({
      numPages: 1,
      getPage: vi.fn(),
      destroy: docDestroy,
    });
    await waitFor(() => expect(docDestroy).toHaveBeenCalledTimes(1));
  });
});
