import { useEffect, useState } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";

export function ImageFileViewer({ file }: { file: WorkspaceFileReadResult }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSrc(null);
    setError(null);
    const bridge = typeof window !== "undefined" ? window.lensElectron : undefined;
    const readImage =
      bridge?.readWorkspaceImageDataUrl ?? bridge?.readToolImageThumbnail;
    if (!readImage) {
      const converted = bridge?.convertFileSrc?.(file.path);
      setSrc(converted ?? localFileUrl(file.path));
      return () => {
        cancelled = true;
      };
    }
    readImage(file.path)
      .then((dataUrl) => {
        if (cancelled) return;
        if (!dataUrl.startsWith("data:image/")) {
          setError("The image preview returned an unsupported format.");
          return;
        }
        setSrc(dataUrl);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(imagePreviewError(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [file.path]);

  if (error) {
    return (
      <div className="file-image-preview-error" role="alert">
        <strong>Could not preview image</strong>
        <span>{error}</span>
      </div>
    );
  }
  if (!src) {
    return (
      <div
        aria-busy="true"
        aria-label={`Loading ${fileName(file.path)}`}
        className="file-image-preview-loading"
        role="status"
      >
        Loading image…
      </div>
    );
  }
  return (
    <div className="file-image-preview-stage">
      <img
        alt={fileName(file.path)}
        className="file-image-preview-image"
        onError={() => setError("The image could not be decoded.")}
        src={src}
      />
    </div>
  );
}

function imagePreviewError(reason: unknown): string {
  if (reason instanceof Error && reason.message) return reason.message;
  return "The image could not be read.";
}

function localFileUrl(path: string): string {
  if (path.startsWith("file://")) return path;
  return path.startsWith("/") ? `file://${path}` : path;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}
