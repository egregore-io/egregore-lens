import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives";
import type { ChatGalleryImage } from "@/stores/workbench/overlays/overlayRef";
import {
  getOverlay,
  registerOverlay,
  type OverlayRenderProps,
} from "@/ui/workbench/overlays/overlayRegistry";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { fileKind } from "@/ui/features/explorer/list/FileKindIcon";
import { useVideoSource } from "@/ui/features/explorer/useVideoSource";
import { isPictureData, isRenderableImageUrl } from "./ChatImageThumbnail";
import "./chatImageGallery.css";

const MAX_SCALE = 8;
const SWIPE_PX = 48;

type View = { scale: number; x: number; y: number };
const FIT: View = { scale: 1, x: 0, y: 0 };

/** a conversation's pictures and videos in an overlay — fit, step, zoom, pan. A video plays where a picture stands. */
export function ChatImageGallery({
  overlayRef,
  close,
}: OverlayRenderProps<"chat-image-gallery">) {
  const { images } = overlayRef;
  const [index, setIndex] = useState(overlayRef.index);
  const [view, setView] = useState<View>(FIT);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const image = images[index] ?? images[0];
  const film = image?.localPath && fileKind(image.localPath) === "film" ? image.localPath : null;
  const { src, unavailable, markUnavailable } = useGalleryImageSource(film ? undefined : image);
  const video = useVideoSource(film);
  const kind = film ? "Video" : "Image";
  const many = images.length > 1;

  useEffect(() => setIndex(overlayRef.index), [overlayRef]);
  useEffect(() => setView(FIT), [index]);
  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  const step = useCallback(
    (delta: number) => {
      if (images.length < 2) return;
      setIndex((current) => (current + delta + images.length) % images.length);
    },
    [images.length],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.isComposing || event.keyCode === 229) return;
      if (event.target instanceof HTMLVideoElement) return;
      if (event.key === "ArrowRight") step(1);
      else if (event.key === "ArrowLeft") step(-1);
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step]);

  // Zoom keeps the point under the cursor (or pinch centre) still.
  const zoomTo = useCallback((nextScale: number, clientX?: number, clientY?: number) => {
    setView((current) => {
      const scale = Math.min(Math.max(nextScale, 1), MAX_SCALE);
      if (scale <= 1.001) return FIT;
      const rect = stageRef.current?.getBoundingClientRect();
      const dx = rect && clientX !== undefined ? clientX - (rect.left + rect.width / 2) : 0;
      const dy = rect && clientY !== undefined ? clientY - (rect.top + rect.height / 2) : 0;
      const ratio = scale / current.scale;
      return {
        scale,
        x: dx - (dx - current.x) * ratio,
        y: dy - (dy - current.y) * ratio,
      };
    });
  }, []);

  const onWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!src) return;
    zoomTo(view.scale * Math.exp(-event.deltaY * 0.0015), event.clientX, event.clientY);
  };

  // Pointer capture retargets clicks to the stage, so test the point too.
  const isOnImage = (event: ReactMouseEvent<HTMLElement>) => {
    const img = imageRef.current ?? videoRef.current;
    if (!img) return false;
    if (event.target === img) return true;
    const rect = img.getBoundingClientRect();
    return rect.width > 0 &&
      event.clientX >= rect.left && event.clientX <= rect.right &&
      event.clientY >= rect.top && event.clientY <= rect.bottom;
  };

  // Double-click on the image toggles fit and 100% (the image's own pixels).
  const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (film || !isOnImage(event)) return;
    if (view.scale > 1.001) {
      setView(FIT);
      return;
    }
    const img = imageRef.current;
    const natural = img && img.clientWidth > 0 ? img.naturalWidth / img.clientWidth : 0;
    zoomTo(natural > 1.01 ? natural : 2, event.clientX, event.clientY);
  };

  // Pointer gestures: one pointer pans when zoomed and swipes when not;
  // two pointers pinch.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ startX: number; startY: number; moved: boolean; pinch: number | null }>({
    startX: 0, startY: 0, moved: false, pinch: null,
  });

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if ((event.target as Element).closest("button, video")) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    event.currentTarget.setPointerCapture?.(event.pointerId);
    if (pointers.current.size === 1) {
      gesture.current = { startX: event.clientX, startY: event.clientY, moved: false, pinch: null };
    } else if (pointers.current.size === 2) {
      gesture.current.pinch = pinchDistance(pointers.current);
      gesture.current.moved = true;
    }
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const last = pointers.current.get(event.pointerId);
    if (!last) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const g = gesture.current;
    if (pointers.current.size >= 2 && g.pinch) {
      const distance = pinchDistance(pointers.current);
      const [a, b] = [...pointers.current.values()];
      zoomTo(view.scale * (distance / g.pinch), (a!.x + b!.x) / 2, (a!.y + b!.y) / 2);
      g.pinch = distance;
      return;
    }
    if (Math.abs(event.clientX - g.startX) + Math.abs(event.clientY - g.startY) > 4) g.moved = true;
    if (view.scale > 1.001) {
      const dx = event.clientX - last.x;
      const dy = event.clientY - last.y;
      setView((current) => ({ ...current, x: current.x + dx, y: current.y + dy }));
    }
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    pointers.current.delete(event.pointerId);
    const g = gesture.current;
    if (pointers.current.size > 0) return;
    if (g.pinch === null && view.scale <= 1.001 && event.pointerType !== "mouse") {
      const dx = event.clientX - g.startX;
      const dy = event.clientY - g.startY;
      if (Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
    }
  };

  // A click on the backdrop around the image closes; a drag or pinch does not.
  const onStageClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (gesture.current.moved) {
      gesture.current.moved = false;
      return;
    }
    if (!isOnImage(event)) close();
  };

  const openInFiles = image?.localPath
    ? () => {
        const path = image.localPath!;
        close({ restoreFocus: false });
        openChatFileInRail(path, { sourceAgent: image.sourceAgent ?? null, inFiles: true });
      }
    : null;

  if (!image) return null;
  const zoomed = view.scale > 1.001;
  return (
    <div
      ref={rootRef}
      className="lens-chat-gallery"
      role="dialog"
      aria-modal="true"
      aria-label={`${kind} ${index + 1} of ${images.length}: ${image.label}`}
      tabIndex={-1}
      data-zoomed={zoomed || undefined}
    >
      <header className="lens-chat-gallery-bar">
        <span className="lens-chat-gallery-meta">
          <span className="lens-chat-gallery-name" title={image.label}>{image.label}</span>
          {many ? (
            <span className="lens-chat-gallery-count" aria-hidden="true">
              {index + 1} / {images.length}
            </span>
          ) : null}
        </span>
        <span className="lens-chat-gallery-actions">
          {openInFiles ? (
            <Button size="sm" variant="primary" onClick={openInFiles}>
              Open in Files
            </Button>
          ) : null}
          <IconButton size="icon-sm" variant="ghost" aria-label="Close" onClick={() => close()}>
            <X size={16} aria-hidden="true" />
          </IconButton>
        </span>
      </header>
      <div
        ref={stageRef}
        className="lens-chat-gallery-stage"
        data-testid="chat-gallery-stage"
        onClick={onStageClick}
        onDoubleClick={onDoubleClick}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {film ? video.src && !video.problem ? (
          <video
            ref={videoRef}
            key={image.key}
            aria-label={image.label}
            className="lens-chat-gallery-image"
            controls
            playsInline
            onError={video.refuse}
            src={video.src}
          />
        ) : video.problem ? (
          <span className="lens-chat-gallery-loading" role="alert">{video.problem}</span>
        ) : (
          <span className="lens-chat-gallery-loading" role="status" aria-busy="true">Loading video…</span>
        ) : src && !unavailable ? (
          <img
            ref={imageRef}
            key={image.key}
            alt={image.label}
            className="lens-chat-gallery-image"
            draggable={false}
            onError={markUnavailable}
            src={src}
            style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
          />
        ) : unavailable ? (
          <span className="lens-chat-gallery-loading" role="alert">Image no longer available</span>
        ) : (
          <span className="lens-chat-gallery-loading" role="status" aria-busy="true">Loading image…</span>
        )}
      </div>
      {many ? (
        <>
          <IconButton
            className="lens-chat-gallery-nav"
            data-side="prev"
            size="icon"
            variant="ghost"
            aria-label="Previous image"
            onClick={() => step(-1)}
          >
            <ChevronLeft size={20} aria-hidden="true" />
          </IconButton>
          <IconButton
            className="lens-chat-gallery-nav"
            data-side="next"
            size="icon"
            variant="ghost"
            aria-label="Next image"
            onClick={() => step(1)}
          >
            <ChevronRight size={20} aria-hidden="true" />
          </IconButton>
        </>
      ) : null}
    </div>
  );
}

function pinchDistance(points: Map<number, { x: number; y: number }>): number {
  const [a, b] = [...points.values()];
  if (!a || !b) return 1;
  return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
}

/** Full-size source: a ready URL, else the image bridges, else unavailable. */
function useGalleryImageSource(image: ChatGalleryImage | undefined): {
  src: string | null;
  unavailable: boolean;
  markUnavailable: () => void;
} {
  const [src, setSrc] = useState<string | null>(image?.src ?? null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    setSrc(image?.src ?? null);
    setUnavailable(false);
    if (!image || image.src) return;
    let cancelled = false;
    void loadGalleryImage(image).then((value) => {
      if (cancelled) return;
      if (value) setSrc(value);
      else setUnavailable(true);
    });
    return () => {
      cancelled = true;
    };
  }, [image]);
  const markUnavailable = useCallback(() => {
    setSrc(null);
    setUnavailable(true);
  }, []);
  return { src, unavailable, markUnavailable };
}

async function loadGalleryImage(image: ChatGalleryImage): Promise<string | null> {
  if (image.load) {
    const picture = await image.load().catch(() => null);
    return isPictureData(picture) ? picture : null;
  }
  const bridge = typeof window !== "undefined" ? window.lensElectron : undefined;
  const path = image.localPath;
  const attempts: (() => Promise<string>)[] = [];
  if (path && image.source === "media" && bridge?.readImageDataUrl) {
    attempts.push(() => bridge.readImageDataUrl(path, image.mimeType));
  }
  // Full-size original first; the tool reader downscales to a 256px thumbnail, so it is only a fallback.
  if (path && bridge?.readWorkspaceImageDataUrl) attempts.push(() => bridge.readWorkspaceImageDataUrl!(path));
  if (path && bridge?.readToolImageThumbnail) attempts.push(() => bridge.readToolImageThumbnail!(path));
  if (image.thumbPath && bridge?.readToolImageThumbnail) {
    const thumb = image.thumbPath;
    attempts.push(() => bridge.readToolImageThumbnail!(thumb));
  }
  for (const attempt of attempts) {
    try {
      const value = await attempt();
      if (isRenderableImageUrl(value)) return value;
    } catch {
      // Try the next reader.
    }
  }
  if (attempts.length > 0) return null;
  if (!path) return null;
  const converted = bridge?.convertFileSrc?.(path);
  if (converted) return converted;
  return path.startsWith("file://") || !path.startsWith("/") ? path : `file://${path}`;
}

/** Register the gallery with OverlayHost (idempotent). */
export function registerChatImageGalleryOverlay(): void {
  if (getOverlay("chat-image-gallery") !== null) return;
  registerOverlay(
    "chat-image-gallery",
    ChatImageGallery,
    { escape: true, backdrop: true },
    { bandClassName: "lens-dialog-frame-overlay lens-chat-gallery-band", bandPlacement: "center" },
  );
}
