import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.mjs?url";
import { pdfTextTarget } from "./reviewGeometry";
import type { ReviewAnchor } from "./reviewTypes";

export type PageMeasure = {
  width: number;
  height: number;
  targets: FrozenTarget[];
};
export type FrozenTarget = ReviewAnchor & {
  color?: string;
  background?: string;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: string;
  angle?: number;
  lineWidth?: number;
};
export type HtmlCapture = {
  width: number;
  height: number;
  targets: FrozenTarget[];
  image: string;
};

export function useReviewPdf(dataUrl: string | null) {
  const [result, setResult] = useState<{
    source: string;
    pdf?: PDFDocumentProxy;
    error?: string;
  }>();
  useEffect(() => {
    if (!dataUrl) return;
    let live = true;
    let task:
      | ReturnType<typeof import("pdfjs-dist/legacy/build/pdf.mjs").getDocument>
      | undefined;
    async function load() {
      const api = await import("pdfjs-dist/legacy/build/pdf.mjs");
      if (!live) return;
      api.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
      task = api.getDocument({ url: dataUrl! });
      const pdf = await task.promise;
      if (live) setResult({ source: dataUrl!, pdf });
    }
    load().catch((e) => {
      if (live) setResult({ source: dataUrl, error: String(e) });
    });
    return () => {
      live = false;
      void task?.destroy().catch(() => {});
    };
  }, [dataUrl]);
  return result?.source === dataUrl ? result : undefined;
}

export function ReviewPdfPage({
  pdf,
  page,
  width,
  onMeasure,
}: {
  pdf: PDFDocumentProxy;
  page: number;
  width: number;
  onMeasure: (n: PageMeasure) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!canvas.current) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      ([entry]) => setVisible(entry.isIntersecting),
      { rootMargin: "650px" },
    );
    io.observe(canvas.current);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    let live = true;
    let task:
      | ReturnType<Awaited<ReturnType<PDFDocumentProxy["getPage"]>>["render"]>
      | undefined;
    // Render each attempt into its own canvas; cancelled old operations can finish asynchronously.
    const buffer = document.createElement("canvas");
    async function paint() {
      const proxy = await pdf.getPage(page);
      if (!live) return;
      const viewport = proxy.getViewport({ scale: 1 });
      const text = await proxy.getTextContent();
      if (!live) return;
      const targets = text.items.flatMap((run, i) => {
        if (!("str" in run) || !run.str.trim()) return [];
        return [
          pdfTextTarget(
            page,
            i,
            run,
            text.styles[run.fontName] ?? {},
            viewport,
          ),
        ];
      });

      const scale = Math.min(
        (Math.min(2, window.devicePixelRatio || 1) * width) / viewport.width,
        4096 / Math.max(viewport.width, viewport.height),
      );
      const renderView = proxy.getViewport({ scale });
      buffer.width = Math.max(1, Math.ceil(renderView.width));
      buffer.height = Math.max(1, Math.ceil(renderView.height));
      task = proxy.render({ canvas: buffer, viewport: renderView });
      await task.promise;
      if (!live || !canvas.current) return;
      canvas.current.width = buffer.width;
      canvas.current.height = buffer.height;
      canvas.current.getContext("2d")?.drawImage(buffer, 0, 0);
      onMeasure({ width: viewport.width, height: viewport.height, targets });
      setError("");
    }
    paint().catch((e) => {
      if (live) setError(String(e));
    });
    return () => {
      live = false;
      task?.cancel();
    };
  }, [pdf, page, width, visible, onMeasure]);
  return (
    <>
      <canvas
        ref={canvas}
        className="review-page-source"
        aria-label={`PDF page ${page}`}
      />
      {error && (
        <span role="alert" className="review-media-error">
          {error}
        </span>
      )}
    </>
  );
}

const captures = new Map<string, Promise<HtmlCapture>>();
export function useReviewHtml(dataUrl: string | null, filePath: string) {
  const [result, setResult] = useState<{
    dataUrl: string;
    filePath: string;
    capture?: HtmlCapture;
    error?: string;
  }>();
  useEffect(() => {
    if (!dataUrl) return;
    let live = true;
    const key = JSON.stringify([dataUrl, filePath]);
    let capture = captures.get(key);
    if (!capture) {
      const fn = window.lensElectron?.captureReviewHtml;
      capture = fn
        ? fn({ filePath, dataUrl })
        : Promise.reject(Error("HTML review requires the desktop renderer."));
      captures.set(key, capture);
      void capture.finally(() => captures.delete(key)).catch(() => {});
    }
    void capture.then(
      (value) => {
        if (live) setResult({ dataUrl, filePath, capture: value });
      },
      (e) => {
        if (live) setResult({ dataUrl, filePath, error: String(e) });
      },
    );
    return () => {
      live = false;
    };
  }, [dataUrl, filePath]);
  return result?.dataUrl === dataUrl && result.filePath === filePath
    ? result
    : undefined;
}
