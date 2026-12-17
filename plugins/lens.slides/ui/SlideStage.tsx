import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  isTextEditableElement,
  type SlideElement,
  type SlideModel,
  type SlideZoom,
} from "./types";

type ResizeCorner = "nw" | "ne" | "sw" | "se";

type ElementBoundsPt = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type ResizeDragState = {
  dataPath: string;
  corner: ResizeCorner;
  startClientX: number;
  startClientY: number;
  canvasWidthPx: number;
  canvasHeightPx: number;
  initial: ElementBoundsPt;
  current: ElementBoundsPt;
};

const MIN_BOX_WIDTH_PT = 40;
const MIN_BOX_HEIGHT_PT = 24;

function fallbackBoundsFor(
  element: SlideElement,
  index: number,
  widthPt: number,
  heightPt: number,
): ElementBoundsPt {
  if (
    typeof element.x === "number" &&
    typeof element.y === "number" &&
    typeof element.width === "number" &&
    typeof element.height === "number" &&
    element.width > 0 &&
    element.height > 0
  ) {
    return {
      x: element.x,
      y: element.y,
      width: element.width,
      height: element.height,
    };
  }
  if (element.kind === "title") {
    return { x: widthPt * 0.07, y: heightPt * 0.1, width: widthPt * 0.86, height: heightPt * 0.16 };
  }
  if (element.kind === "subtitle" || element.kind === "body") {
    return { x: widthPt * 0.07, y: heightPt * 0.3, width: widthPt * 0.86, height: heightPt * 0.45 };
  }
  const offset = (index % 4) * 28;
  return {
    x: Math.min(widthPt - 220, 80 + offset),
    y: Math.min(heightPt - 100, 120 + offset),
    width: Math.min(320, widthPt * 0.4),
    height: Math.min(84, heightPt * 0.18),
  };
}

function computeResizedBounds(
  initial: ElementBoundsPt,
  corner: ResizeCorner,
  deltaPtX: number,
  deltaPtY: number,
  slideWidthPt: number,
  slideHeightPt: number,
): ElementBoundsPt {
  let { x, y, width, height } = initial;
  const right = initial.x + initial.width;
  const bottom = initial.y + initial.height;

  if (corner === "se" || corner === "ne") {
    width = Math.max(MIN_BOX_WIDTH_PT, Math.min(slideWidthPt - x, initial.width + deltaPtX));
  } else {
    const nextX = Math.max(0, Math.min(right - MIN_BOX_WIDTH_PT, initial.x + deltaPtX));
    x = nextX;
    width = right - nextX;
  }

  if (corner === "se" || corner === "sw") {
    height = Math.max(MIN_BOX_HEIGHT_PT, Math.min(slideHeightPt - y, initial.height + deltaPtY));
  } else {
    const nextY = Math.max(0, Math.min(bottom - MIN_BOX_HEIGHT_PT, initial.y + deltaPtY));
    y = nextY;
    height = bottom - nextY;
  }

  return {
    x: Math.round(x * 10) / 10,
    y: Math.round(y * 10) / 10,
    width: Math.round(width * 10) / 10,
    height: Math.round(height * 10) / 10,
  };
}

export type SlideStageProps = {
  loading: boolean;
  error: string | null;
  slide: SlideModel | null;
  slideCount: number;
  widthPt: number;
  heightPt: number;
  widthPx: number;
  heightPx: number;
  editable: boolean;
  zoom: SlideZoom;
  selectedDataPath: string | null;
  inlineTextDraft: { dataPath: string; text: string } | null;
  canAddFirstSlide: boolean;
  onSelectElement: (dataPath: string) => void;
  onInlineTextChange: (dataPath: string, text: string) => void;
  onInlineTextBlur: () => void;
  onResizeCommit: (dataPath: string, bounds: ElementBoundsPt) => void;
  onAddFirstSlide: () => void;
  onRetryInspect: () => void;
  onOpenDefault: () => void;
};

export function SlideStage({
  loading,
  error,
  slide,
  slideCount,
  widthPt,
  heightPt,
  widthPx,
  heightPx,
  editable,
  zoom,
  selectedDataPath,
  inlineTextDraft,
  canAddFirstSlide,
  onSelectElement,
  onInlineTextChange,
  onInlineTextBlur,
  onResizeCommit,
  onAddFirstSlide,
  onRetryInspect,
  onOpenDefault,
}: SlideStageProps) {
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [shellWidthPx, setShellWidthPx] = useState<number>(widthPx || 1280);
  const [editingDataPath, setEditingDataPath] = useState<string | null>(null);
  const [resizeDrag, setResizeDrag] = useState<ResizeDragState | null>(null);
  const resizeDragRef = useRef<ResizeDragState | null>(null);
  resizeDragRef.current = resizeDrag;

  // Clear inline text focus if selection or editability changes.
  useEffect(() => {
    if (!editable || editingDataPath !== selectedDataPath) {
      setEditingDataPath(null);
    }
  }, [editable, editingDataPath, selectedDataPath]);

  // Keep sanitized slide HTML scaled smoothly to the live canvas shell width.
  useEffect(() => {
    const node = canvasRef.current;
    if (!node) return;
    const measure = () => {
      if (node.clientWidth > 0) setShellWidthPx(node.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [loading, slide?.index, zoom]);

  // Window pointer tracking while dragging a corner resize handle.
  useEffect(() => {
    if (!resizeDrag) return;
    const onMouseMove = (ev: MouseEvent) => {
      const active = resizeDragRef.current;
      if (!active) return;
      const dxPx = ev.clientX - active.startClientX;
      const dyPx = ev.clientY - active.startClientY;
      const dxPt = (dxPx / Math.max(1, active.canvasWidthPx)) * (widthPt || 960);
      const dyPt = (dyPx / Math.max(1, active.canvasHeightPx)) * (heightPt || 540);
      const next = computeResizedBounds(
        active.initial,
        active.corner,
        dxPt,
        dyPt,
        widthPt || 960,
        heightPt || 540,
      );
      setResizeDrag((prev) => (prev ? { ...prev, current: next } : null));
    };
    const onMouseUp = () => {
      const active = resizeDragRef.current;
      setResizeDrag(null);
      if (!active) return;
      const changed =
        active.current.x !== active.initial.x ||
        active.current.y !== active.initial.y ||
        active.current.width !== active.initial.width ||
        active.current.height !== active.initial.height;
      if (changed) {
        onResizeCommit(active.dataPath, active.current);
      }
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [heightPt, onResizeCommit, resizeDrag !== null, widthPt]);

  const safeWidthPt = widthPt > 0 ? widthPt : 960;
  const safeHeightPt = heightPt > 0 ? heightPt : 540;
  const safeWidthPx = widthPx > 0 ? widthPx : 1280;
  const safeHeightPx = heightPx > 0 ? heightPx : 720;
  const htmlScale = shellWidthPx > 0 ? shellWidthPx / safeWidthPx : 1;

  const hasHtml = Boolean(slide?.html && slide.html.trim().length > 0);
  const sanitizedMarkup = useMemo(
    () => ({ __html: slide?.html ?? "" }),
    [slide?.html],
  );

  const handleStageHtmlClick = (ev: ReactMouseEvent<HTMLDivElement>) => {
    if (!editable) return;
    const target = ev.target instanceof Element ? ev.target.closest("[data-path]") : null;
    const path = target?.getAttribute("data-path");
    if (path) {
      onSelectElement(path);
    }
  };

  const startResize = (
    ev: ReactMouseEvent<HTMLButtonElement>,
    dataPath: string,
    corner: ResizeCorner,
    initial: ElementBoundsPt,
  ) => {
    if (!editable) return;
    ev.preventDefault();
    ev.stopPropagation();
    const rect = canvasRef.current?.getBoundingClientRect();
    setResizeDrag({
      dataPath,
      corner,
      startClientX: ev.clientX,
      startClientY: ev.clientY,
      canvasWidthPx: rect && rect.width > 0 ? rect.width : safeWidthPx,
      canvasHeightPx: rect && rect.height > 0 ? rect.height : safeHeightPx,
      initial,
      current: initial,
    });
  };

  if (loading) {
    return (
      <div className="sl-stage" data-testid="slides-stage">
        <div
          className="sl-canvas-shell"
          data-editable="false"
          data-zoom={zoom}
          role="status"
          aria-busy="true"
          aria-label="Loading presentation"
        >
          <div className="sl-skel-canvas">
            <div className="sl-skel-row">
              <span className="sl-skel-box sl-skel-h-md sl-skel-w-22" />
              <span className="sl-skel-box sl-skel-h-md sl-skel-w-14" />
            </div>
            <div className="sl-skel-body">
              <span className="sl-skel-box sl-skel-h-lg sl-skel-w-60" />
              <span className="sl-skel-box sl-skel-h-md sl-skel-w-82" />
              <span className="sl-skel-box sl-skel-h-md sl-skel-w-72" />
              <span className="sl-skel-box sl-skel-h-md sl-skel-w-66" />
            </div>
            <div className="sl-skel-row">
              <span className="sl-skel-box sl-skel-h-sm sl-skel-w-30" />
              <span className="sl-skel-box sl-skel-h-sm sl-skel-w-14" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="sl-stage" data-testid="slides-stage">
        <div className="sl-empty-state" role="alert" data-testid="slides-error-state">
          <h3>Could not render presentation</h3>
          <p>{error}</p>
          <div className="sl-empty-actions">
            <button type="button" className="sl-ro-action" onClick={onRetryInspect}>
              Retry
            </button>
            <button type="button" className="sl-ro-action" onClick={onOpenDefault}>
              Open in app
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (slideCount === 0 || !slide) {
    return (
      <div className="sl-stage" data-testid="slides-stage">
        <div className="sl-empty-state" data-testid="slides-empty-state">
          <h3>Empty presentation</h3>
          <p>This .pptx deck has 0 slides.</p>
          {canAddFirstSlide ? (
            <button
              type="button"
              className="sl-ro-action sl-ro-action--primary"
              onClick={onAddFirstSlide}
            >
              Add first slide
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="sl-stage" data-testid="slides-stage">
      <div
        ref={canvasRef}
        className="sl-canvas-shell"
        data-editable={editable ? "true" : "false"}
        data-zoom={zoom}
        data-testid="slides-canvas"
        style={{
          aspectRatio: `${safeWidthPt} / ${safeHeightPt}`,
          width: zoom === "fit" ? `min(100%, ${(safeWidthPt / safeHeightPt) * 100}cqh)` : undefined,
        }}
      >
        {hasHtml ? (
          <div
            className="sl-html-layer"
            data-testid="slides-html-layer"
            onClick={handleStageHtmlClick}
          >
            <div
              className="sl-html-scale"
              style={{
                width: `${safeWidthPx}px`,
                height: `${safeHeightPx}px`,
                transform: `scale(${htmlScale})`,
              }}
              dangerouslySetInnerHTML={sanitizedMarkup}
            />
          </div>
        ) : (
          <div className="sl-fallback-slide" data-testid="slides-fallback-layer">
            <h2 className="sl-fallback-title">
              {slide.title || `Slide ${slide.index}`}
            </h2>
            {slide.elements
              .filter((el) => el.kind !== "title" && el.text.trim())
              .map((el) => (
                <p key={el.dataPath} className="sl-fallback-body">
                  {el.text}
                </p>
              ))}
          </div>
        )}

        {editable ? (
          <div className="sl-overlay-layer" data-testid="slides-overlay-layer">
            {slide.elements.map((el, index) => {
              const isSelected = el.dataPath === selectedDataPath;
              const baseBounds = fallbackBoundsFor(el, index, safeWidthPt, safeHeightPt);
              const bounds =
                resizeDrag && resizeDrag.dataPath === el.dataPath
                  ? resizeDrag.current
                  : baseBounds;
              const textEditable = isTextEditableElement(el);
              const isEditingText = isSelected && textEditable && editingDataPath === el.dataPath;
              const currentText =
                inlineTextDraft && inlineTextDraft.dataPath === el.dataPath
                  ? inlineTextDraft.text
                  : el.text;

              return (
                <div
                  key={el.dataPath}
                  className={isSelected ? "sl-el is-selected" : "sl-el"}
                  data-path={el.dataPath}
                  data-kind={el.kind}
                  data-selected={isSelected ? "true" : "false"}
                  role="button"
                  tabIndex={0}
                  aria-label={`${el.kind} ${el.name || el.dataPath}`}
                  style={{
                    left: `${(bounds.x / safeWidthPt) * 100}%`,
                    top: `${(bounds.y / safeHeightPt) * 100}%`,
                    width: `${(bounds.width / safeWidthPt) * 100}%`,
                    height: `${(bounds.height / safeHeightPt) * 100}%`,
                  }}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onSelectElement(el.dataPath);
                    if (textEditable) {
                      setEditingDataPath(el.dataPath);
                    }
                  }}
                  onKeyDown={(ev) => {
                    if (ev.target !== ev.currentTarget) return;
                    if (ev.key === "Enter" || ev.key === " ") {
                      ev.preventDefault();
                      onSelectElement(el.dataPath);
                      if (textEditable) {
                        setEditingDataPath(el.dataPath);
                      }
                    }
                  }}
                >
                  {isEditingText ? (
                    <textarea
                      className="sl-inline-editor"
                      aria-label={`Edit ${el.kind} text`}
                      data-testid="slides-inline-text-editor"
                      value={currentText}
                      autoFocus
                      style={{
                        fontWeight: el.bold ? 680 : 450,
                        fontStyle: el.italic ? "italic" : "normal",
                        textAlign:
                          el.align === "center" || el.align === "right"
                            ? el.align
                            : "left",
                        fontSize: el.fontSizePt ? `${Math.max(11, Math.min(36, el.fontSizePt * htmlScale))}px` : undefined,
                      }}
                      onClick={(ev) => ev.stopPropagation()}
                      onChange={(ev) => onInlineTextChange(el.dataPath, ev.target.value)}
                      onBlur={() => {
                        setEditingDataPath(null);
                        onInlineTextBlur();
                      }}
                    />
                  ) : null}

                  <div className="sl-el-handles" aria-hidden="true">
                    {(["nw", "ne", "sw", "se"] as const).map((corner) => (
                      <button
                        key={corner}
                        type="button"
                        tabIndex={-1}
                        className={`sl-handle ${corner}`}
                        data-resize-handle={corner}
                        aria-label={`Resize ${corner}`}
                        onMouseDown={(ev) => startResize(ev, el.dataPath, corner, bounds)}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}
