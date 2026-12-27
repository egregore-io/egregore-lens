import "./attachments.css";
import { useEffect, useState } from "react";

export type ChatImageThumbnailRef = {
  label: string;
  localPath?: string;
  mimeType?: string | null;
  src?: string;
};

export const IMAGE_UNAVAILABLE_TEXT = "Image no longer available";

export function ChatImageThumbnail({ image }: { image: ChatImageThumbnailRef }) {
  const [src, setSrc] = useState(image.src ?? null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    setSrc(image.src ?? null);
    setUnavailable(false);
    if (image.src || !image.localPath) return;
    const bridge = typeof window !== "undefined" ? window.lensElectron : undefined;
    let cancelled = false;
    const markUnavailable = () => {
      if (!cancelled) {
        setSrc(null);
        setUnavailable(true);
      }
    };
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
        else markUnavailable();
      })
      .catch(markUnavailable);
    return () => {
      cancelled = true;
    };
  }, [image.localPath, image.mimeType, image.src]);

  if (unavailable) {
    return (
      <div
        className="lens-chat-user-media-placeholder lens-chat-user-media-unavailable"
        role="status"
      >
        {IMAGE_UNAVAILABLE_TEXT}
      </div>
    );
  }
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
      onError={() => {
        setSrc(null);
        setUnavailable(true);
      }}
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

/** A picture's pixels and nothing else: never SVG, a page or an address to fetch. */
export function isPictureData(value: unknown): value is string {
  return typeof value === "string" && /^data:image\/(?:png|jpeg|webp|gif|avif|apng);base64,/.test(value);
}

function localImageUrl(path: string): string {
  if (typeof window !== "undefined") {
    const converted = window.lensElectron?.convertFileSrc?.(path);
    if (converted) return converted;
  }
  if (path.startsWith("file://")) return path;
  return path.startsWith("/") ? `file://${path}` : path;
}
