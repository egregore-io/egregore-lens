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
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!runtime?.artifacts?.artifactUrlForPath) {
      setStatus("Electron artifact server bridge is not available.");
      return;
    }

    void runtime.artifacts
      .artifactUrlForPath("project", file.path)
      .then(async (url) => {
        setStatus("Loading PDF");
        const loadingTask = pdfjs.getDocument({ url });
        const pdf = await loadingTask.promise;
        if (cancelled) return;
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
        await page.render({ canvas, canvasContext: context, viewport }).promise;
        if (!cancelled) setStatus(`Page 1 of ${pdf.numPages}`);
      })
      .catch((error) => {
        if (!cancelled) setStatus(error instanceof Error ? error.message : "PDF render failed");
      });

    return () => {
      cancelled = true;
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
