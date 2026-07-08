import { useEffect, useMemo, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.mjs?url";
import { artifactUrlForPath } from "@/runtime/transports/electronArtifactServer";
import type { BrowserTab } from "@/ui/features/explorer/browserTabs";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export function PdfViewer({ tab }: { tab: BrowserTab }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [status, setStatus] = useState("Preparing PDF");
  const sourceLabel = useMemo(() => {
    if (tab.source.kind === "path") return tab.source.path;
    return tab.source.url;
  }, [tab.source]);

  useEffect(() => {
    let cancelled = false;
    const canvas = canvasRef.current;
    if (!canvas) return;

    void resolvePdfUrl(tab)
      .then(async (url) => {
        if (!url) {
          setStatus("Register an artifact root to render this PDF");
          return;
        }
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
  }, [tab]);

  return (
    <section className="browser-pdf-viewer" aria-label={`${tab.title} PDF viewer`}>
      <div className="browser-pdf-toolbar">
        <strong>pdf.js viewer</strong>
        <span>{status}</span>
      </div>
      <div className="browser-pdf-stage">
        <div className="browser-pdf-page" role="document">
          <canvas ref={canvasRef} aria-label={`${tab.title} first page`} />
          <small>{sourceLabel}</small>
        </div>
      </div>
    </section>
  );
}

async function resolvePdfUrl(tab: BrowserTab): Promise<string | null> {
  if (tab.source.kind === "url") return tab.source.url;
  try {
    return await artifactUrlForPath("project", tab.source.path);
  } catch {
    return null;
  }
}
