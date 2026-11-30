import { useEffect, useMemo, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.mjs?url";
import { useLensRuntimeOptional } from "@/runtime";
import type { WorkspaceFileReadResult } from "@/lib/types";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export function PdfFileViewer({ file }: { file: WorkspaceFileReadResult }) {
  const runtime = useLensRuntimeOptional();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [status, setStatus] = useState("Preparing PDF");
  const title = useMemo(() => fileName(file.path), [file.path]);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: ReturnType<typeof pdfjs.getDocument> | null = null;
    let pdfDoc: Awaited<ReturnType<typeof pdfjs.getDocument>["promise"]> | null = null;
    let renderTask: { cancel(): void; promise: Promise<unknown> } | null = null;
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!runtime?.artifacts?.artifactUrlForPath) {
      setStatus("Electron artifact server bridge is not available.");
      return;
    }

    const destroyDocument = () => {
      try {
        renderTask?.cancel();
      } catch {
        // ignore cancel races
      }
      renderTask = null;
      const doc = pdfDoc as { destroy?: () => Promise<void> } | null;
      pdfDoc = null;
      if (doc && typeof doc.destroy === "function") {
        void doc.destroy().catch(() => {});
      }
      const task = loadingTask;
      loadingTask = null;
      if (task) {
        void task.destroy().catch(() => {});
      }
    };

    void runtime.artifacts
      .artifactUrlForPath("project", file.path)
      .then(async (url) => {
        if (cancelled) return;
        setStatus("Loading PDF");
        const task = pdfjs.getDocument({ url });
        loadingTask = task;
        const pdf = await task.promise;
        if (cancelled) {
          const destroyable = pdf as unknown as { destroy?: () => Promise<void> };
          if (typeof destroyable.destroy === "function") {
            void destroyable.destroy().catch(() => {});
          }
          return;
        }
        pdfDoc = pdf;
        const page = await pdf.getPage(1);
        if (cancelled) return;
        const viewport = page.getViewport({ scale: 1.2 });
        const context = canvas.getContext("2d");
        if (!context) {
          setStatus("Canvas unavailable");
          return;
        }
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        const activeRender = page.render({ canvas, canvasContext: context, viewport });
        renderTask = activeRender;
        await activeRender.promise;
        if (renderTask === activeRender) renderTask = null;
        page.cleanup();
        if (!cancelled) setStatus(`Page 1 of ${pdf.numPages}`);
      })
      .catch((error) => {
        if (!cancelled) setStatus(error instanceof Error ? error.message : "PDF render failed");
      });

    return () => {
      cancelled = true;
      destroyDocument();
    };
  }, [file.path, runtime]);

  return (
    <section className="file-pdf-viewer" aria-label={`${title} PDF viewer`}>
      <div className="file-pdf-toolbar">
        <strong>pdf.js viewer</strong>
        <span>{status}</span>
      </div>
      <div className="file-pdf-stage">
        <div className="file-pdf-page" role="document">
          <canvas ref={canvasRef} aria-label={`${title} first page`} />
          <small>{file.path}</small>
        </div>
      </div>
    </section>
  );
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}
