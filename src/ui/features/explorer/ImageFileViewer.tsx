import { useCallback, useEffect, useRef, useState } from "react";
import { useFileLooks } from "@/lib/fileChanges";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { PictureDock } from "./FileDock";
import { OpenInEditor } from "./OpenInEditor";

const SIZES = [25, 50, 75, 100, 125, 150, 200, 300, 400];

export function ImageFileViewer({ file, dock }: {
  file: WorkspaceFileReadResult;
  /** Tools over the picture; `onNote` is absent where nothing can be noted. */
  dock?: { onNote?: () => void };
}) {
  const image = useRef<HTMLImageElement>(null);
  // 100 is the picture as it fits; `fits` is how wide that was.
  const [size, setSize] = useState({ percent: 100, fits: 0 });
  const go = (percent: number) => setSize((now) => ({
    percent,
    fits: now.percent === 100 ? image.current?.clientWidth || image.current?.naturalWidth || 0 : now.fits,
  }));
  const at = SIZES.indexOf(size.percent);
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const visitRef = useRef<object | null>(null);
  const busyRef = useRef<object | null>(null);
  const missedRef = useRef(false);
  const revisionRef = useRef(0);

  const loadImage = useCallback((path: string, mine: object, initial: boolean) => {
    const bridge = typeof window !== "undefined" ? window.lensElectron : undefined;
    const readImage =
      bridge?.readWorkspaceImageDataUrl ?? bridge?.readToolImageThumbnail;
    if (!readImage) {
      const converted = bridge?.convertFileSrc?.(path);
      const base = converted ?? localFileUrl(path);
      setError(null);
      setSrc(initial ? base : withCacheBust(base, revisionRef.current));
      return;
    }
    busyRef.current = mine;
    readImage(path)
      .then((dataUrl) => {
        if (visitRef.current !== mine) return;
        if (!dataUrl.startsWith("data:image/")) {
          setError("The image preview returned an unsupported format.");
          return;
        }
        setError(null);
        setSrc(dataUrl);
      })
      .catch((reason: unknown) => {
        if (visitRef.current === mine) setError(imagePreviewError(reason));
      })
      .finally(() => {
        if (busyRef.current === mine) busyRef.current = null;
        if (visitRef.current === mine && missedRef.current) {
          missedRef.current = false;
          revisionRef.current += 1;
          loadImage(path, mine, false);
        }
      });
  }, []);

  useEffect(() => {
    const mine = {};
    visitRef.current = mine;
    busyRef.current = null;
    missedRef.current = false;
    revisionRef.current = 0;
    setSrc(null);
    setError(null);
    setSize({ percent: 100, fits: 0 });
    loadImage(file.path, mine, true);
    return () => {
      if (visitRef.current === mine) visitRef.current = null;
    };
  }, [file.path, loadImage]);

  useFileLooks(file.path, true, () => {
    const mine = visitRef.current;
    if (!mine) return;
    if (busyRef.current === mine) {
      missedRef.current = true;
      return;
    }
    revisionRef.current += 1;
    loadImage(file.path, mine, false);
  });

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
        data-lens-opening-pending="" aria-busy="true"
        aria-label={`Loading ${fileName(file.path)}`}
        className="file-image-preview-loading"
        role="status"
      >
        Loading image…
      </div>
    );
  }
  return (
    <>
      <div className="file-image-preview-stage">
        <img
          ref={image}
          alt={fileName(file.path)}
          className="file-image-preview-image"
          onError={() => setError("The image could not be decoded.")}
          src={src}
          style={size.percent === 100 ? undefined
            : { width: Math.round(size.fits * size.percent / 100), maxWidth: "none", maxHeight: "none" }}
        />
      </div>
      {dock ? (
        <PictureDock percent={size.percent} onNote={dock.onNote} onFit={() => go(100)}
          onSmaller={at > 0 ? () => go(SIZES[at - 1]!) : null}
          onLarger={at < SIZES.length - 1 ? () => go(SIZES[at + 1]!) : null}>
          <OpenInEditor file={file} />
        </PictureDock>
      ) : null}
    </>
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

function withCacheBust(url: string, version: number): string {
  if (url.startsWith("data:")) return url;
  const hashIndex = url.indexOf("#");
  const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : "";
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}v=${version}${hash}`;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}
