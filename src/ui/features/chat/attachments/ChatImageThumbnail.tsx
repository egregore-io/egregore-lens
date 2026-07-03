import { useEffect, useState } from "react";

export type ChatImageThumbnailRef = {
  label: string;
  localPath?: string;
  mimeType?: string | null;
  src?: string;
};

export function ChatImageThumbnail({ image }: { image: ChatImageThumbnailRef }) {
  const [src, setSrc] = useState(image.src ?? null);
  useEffect(() => {
    setSrc(image.src ?? null);
    if (image.src || !image.localPath) return;
    const bridge = typeof window !== "undefined" ? window.lensElectron : undefined;
    let cancelled = false;
    const fallback = () => {
      if (!cancelled) setSrc(localImageUrl(image.localPath!));
    };
    if (!bridge?.readImageDataUrl) {
      fallback();
      return () => {
        cancelled = true;
      };
    }
    bridge
      .readImageDataUrl(image.localPath, image.mimeType)
      .then((dataUrl) => {
        if (!cancelled && isRenderableImageUrl(dataUrl)) setSrc(dataUrl);
        else fallback();
      })
      .catch(fallback);
    return () => {
      cancelled = true;
    };
  }, [image.localPath, image.mimeType, image.src]);

  if (!src) {
    return (
      <div className="lens-chat-user-media-placeholder">
        Loading image...
      </div>
    );
  }
  return (
    <img
      alt={image.label}
      className="lens-chat-user-media-thumb"
      loading="lazy"
      src={src}
    />
  );
}

export function isRenderableImageUrl(value: string): boolean {
  return (
    value.startsWith("data:image/") ||
    value.startsWith("blob:") ||
    value.startsWith("http://") ||
    value.startsWith("https://")
  );
}

function localImageUrl(path: string): string {
  if (typeof window !== "undefined") {
    const converted = window.lensElectron?.convertFileSrc?.(path);
    if (converted) return converted;
  }
  if (path.startsWith("file://")) return path;
  return path.startsWith("/") ? `file://${path}` : path;
}
