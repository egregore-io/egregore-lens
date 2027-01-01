import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import type { ReviewMark, ReviewSuggestion } from "@/runtime/types/reviews";
import type { ReviewAnchor } from "../review/reviewTypes";
import { PdfPageMarksLayer } from "./PdfMarkOverlay";
import { createPdfCommentAnchorPage } from "./pdfPageIdentity";
import { elementAt, isInside, mulAffine, pictureElementsOf, rectAround, textElementsOf, type PdfPageElement, type PdfPageRect, type PdfTextRun } from "./pdfPageElements";
import { pictureOfPdfArea } from "./pdfAreaPicture";
import type { PdfPick } from "./PdfSelectionBar";
import { isPdfText, PdfTextLayer, selectedPdfText } from "./PdfTextLayer";
import { PdfTrackedSuggestionsOverlay } from "./PdfTrackedSuggestionsOverlay";
import {
  normalizePageRotation,
  type HighlightSwatch,
  type PdfAnnotation,
  type PdfFormFieldMeta,
  type PdfPageItem,
  type PdfPageViewportGeometry,
  type PdfPoint,
  type PdfTool,
} from "./pdfDocumentModel";

const noop = () => {};

const placeOf = ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) =>
  ({ left: `${x * 100}%`, top: `${y * 100}%`, width: `${width * 100}%`, height: `${height * 100}%` });

/** With a little room around it. */
const outlineOf = (rect: { x: number; y: number; width: number; height: number }) => {
  const { left, top, width, height } = placeOf(rect);
  return { left: `calc(${left} - 4px)`, top: `calc(${top} - 3px)`, width: `calc(${width} + 8px)`, height: `calc(${height} + 6px)` };
};

const clearBrowserSelection = () => document.getSelection()?.removeAllRanges();

/** The page as a selection names it. */
function selectionPage(item: PdfPageItem, displayNumber: number) {
  const { page, key } = createPdfCommentAnchorPage(item, displayNumber);
  return { page, shownPage: displayNumber, ...(key ? { anchorKey: key } : {}) };
}

export interface PdfSearchHit {
  pageId: string;
  leftPct: number;
  topPct: number;
  widthPct: number;
  heightPct: number;
}

interface WidgetRect {
  name: string;
  leftPct: number;
  topPct: number;
  widthPct: number;
  heightPct: number;
}

export function PdfPageThumb({
  pdfDoc,
  item,
  displayNumber,
  active,
  editable,
  saving = false,
  canMoveUp,
  canMoveDown,
  canDelete,
  onSelect,
  onMoveUp,
  onMoveDown,
  onRotate,
  onDelete,
}: {
  pdfDoc: pdfjs.PDFDocumentProxy | null;
  item: PdfPageItem;
  displayNumber: number;
  active: boolean;
  editable: boolean;
  saving?: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  canDelete: boolean;
  onSelect: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onRotate: () => void;
  onDelete: () => void;
}) {
  const itemRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [visible, setVisible] = useState(
    () => typeof IntersectionObserver !== "function",
  );

  useEffect(() => {
    if (visible) return;
    const node = itemRef.current;
    if (!node || typeof IntersectionObserver !== "function") {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: "200px 0px" },
    );
    io.observe(node);
    return () => io.disconnect();
  }, [visible]);

  useEffect(() => {
    let cancelled = false;
    const canvas = canvasRef.current;
    if (!visible || !canvas || !pdfDoc || item.origin === "blank") return;
    let renderTask: pdfjs.RenderTask | null = null;

    void pdfDoc
      .getPage(item.sourceIndex + 1)
      .then(async (page) => {
        if (cancelled) return;
        const rot = normalizePageRotation((page.rotate ?? 0) + item.rotationDelta);
        const baseVp = page.getViewport({ scale: 1, rotation: rot });
        const scale = Math.min(130 / Math.max(1, baseVp.width), 168 / Math.max(1, baseVp.height));
        const vp = page.getViewport({ scale, rotation: rot });
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        canvas.width = Math.max(1, Math.floor(vp.width));
        canvas.height = Math.max(1, Math.floor(vp.height));
        renderTask = page.render({ canvas, canvasContext: ctx, viewport: vp });
        await renderTask.promise;
        if (typeof page.cleanup === "function") {
          page.cleanup();
        }
      })
      .catch(() => {
        // Ignore cancelled/disposed thumbnail render tasks.
      });

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [visible, pdfDoc, item.origin, item.sourceIndex, item.rotationDelta]);

  return (
    <div
      ref={itemRef}
      className={`pdf-thumb-item${active ? " is-active" : ""}`}
      role="button"
      tabIndex={0}
      aria-current={active ? "page" : undefined}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
    >
      <div className="pdf-thumb-frame">
        {item.origin === "blank" ? (
          <span className="pdf-sheet-blank">Blank</span>
        ) : (
          <canvas ref={canvasRef} aria-label={`Thumbnail page ${displayNumber}`} />
        )}
        {editable ? (
          <div className="pdf-thumb-ops" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="pdf-thumb-op"
              disabled={saving || !canMoveUp}
              title="Move page up"
              aria-label={`Move page ${displayNumber} up`}
              onClick={onMoveUp}
            >
              ↑
            </button>
            <button
              type="button"
              className="pdf-thumb-op"
              disabled={saving || !canMoveDown}
              title="Move page down"
              aria-label={`Move page ${displayNumber} down`}
              onClick={onMoveDown}
            >
              ↓
            </button>
            <button
              type="button"
              className="pdf-thumb-op"
              disabled={saving}
              title="Rotate 90° clockwise"
              aria-label={`Rotate page ${displayNumber} 90 degrees`}
              onClick={onRotate}
            >
              ↻
            </button>
            <button
              type="button"
              className="pdf-thumb-op"
              disabled={saving || !canDelete}
              title="Delete page"
              aria-label={`Delete page ${displayNumber}`}
              onClick={onDelete}
            >
              ×
            </button>
          </div>
        ) : null}
      </div>
      <div className="pdf-thumb-foot">
        <span className="pdf-thumb-num">
          {displayNumber}
          {item.rotationDelta ? ` · ${item.rotationDelta}°` : ""}
        </span>
      </div>
    </div>
  );
}

export function PdfPageSheet({
  pdfDoc,
  title,
  item,
  displayNumber,
  zoomWidthPx,
  editable,
  saving = false,
  activeTool,
  highlightSwatch,
  annotations,
  searchHits,
  currentHitIndex,
  hitOffset,
  formFieldsByName,
  formValues,
  onFormChange,
  onAddAnnotation,
  onUpdateAnnotationText,
  onDeleteAnnotation,
  onSelectPage,
  registerPageEl,
  onViewportGeometry,
  suggestions = [],
  currentBaseHash = null,
  suggestionsBusy = false,
  activeSuggestionId = null,
  onAcceptSuggestion,
  onRejectSuggestion,
  onFollowUpSuggestion,
  marks = [],
  activeMarkId = null,
  draftAnchor = null,
  onSelectMark,
  pick = null,
  onPick,
  onHighlightLines,
  onStartCommentAnchor,
}: {
  pdfDoc: pdfjs.PDFDocumentProxy | null;
  title: string;
  item: PdfPageItem;
  displayNumber: number;
  zoomWidthPx: number;
  editable: boolean;
  saving?: boolean;
  activeTool: PdfTool;
  highlightSwatch: HighlightSwatch;
  annotations: PdfAnnotation[];
  searchHits: PdfSearchHit[];
  currentHitIndex: number;
  hitOffset: number;
  formFieldsByName: ReadonlyMap<string, PdfFormFieldMeta>;
  formValues: Record<string, string | boolean>;
  onFormChange: (name: string, value: string | boolean) => void;
  onAddAnnotation: (ann: PdfAnnotation) => void;
  onUpdateAnnotationText: (id: string, text: string) => void;
  onDeleteAnnotation: (id: string) => void;
  onSelectPage: () => void;
  registerPageEl: (pageId: string, el: HTMLDivElement | null) => void;
  onViewportGeometry?: (pageId: string, geom: PdfPageViewportGeometry) => void;
  suggestions?: readonly ReviewSuggestion[];
  currentBaseHash?: string | null;
  suggestionsBusy?: boolean;
  activeSuggestionId?: string | null;
  onAcceptSuggestion?: (suggestion: ReviewSuggestion) => void;
  onRejectSuggestion?: (suggestion: ReviewSuggestion) => void;
  onFollowUpSuggestion?: (suggestion: ReviewSuggestion) => void;
  marks?: readonly ReviewMark[];
  activeMarkId?: string | null;
  draftAnchor?: ReviewAnchor | null;
  onSelectMark?: (markId: string) => void;
  /** The words or the thing chosen here, or null. */
  pick?: PdfPick | null;
  onPick?: (pick: PdfPick | null) => void;
  onHighlightLines?: (pageId: string, lines: readonly PdfPageRect[]) => void;
  /** An area comes with its picture; null when it cannot be drawn. */
  onStartCommentAnchor?: (anchor: ReviewAnchor, picture?: Promise<File | null>) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const pageTextRunsRef = useRef<PdfTextRun[]>([]);
  const elementsRef = useRef<{ words: PdfPageElement[]; pictures: PdfPageElement[]; asked: boolean }>({ words: [], pictures: [], asked: false });
  const [pointed, setPointed] = useState<PdfPageElement | null>(null);
  const onViewportGeometryRef = useRef(onViewportGeometry);
  onViewportGeometryRef.current = onViewportGeometry;
  const [dims, setDims] = useState<{ width: number; height: number }>({
    width: zoomWidthPx,
    height: Math.round(zoomWidthPx * (792 / 612)),
  });
  const [widgets, setWidgets] = useState<WidgetRect[]>([]);
  const [dragBox, setDragBox] = useState<{
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    shiftKey?: boolean;
  } | null>(null);
  const [liveStroke, setLiveStroke] = useState<PdfPoint[] | null>(null);
  // A new scale, rotation, or backing document is unready immediately, even
  // before the render effect starts replacing the previous canvas pixels.
  const renderStamp = useMemo(() => ({}), [pdfDoc, item.origin, item.sourceIndex, item.rotationDelta, zoomWidthPx, formFieldsByName]);
  const [renderedStamp, setRenderedStamp] = useState<object | null>(null);

  useEffect(() => {
    let cancelled = false;
    const canvas = canvasRef.current;
    if (item.origin === "blank") {
      const portrait = item.rotationDelta === 0 || item.rotationDelta === 180;
      const ratio = portrait ? 792 / 612 : 612 / 792;
      setDims({ width: zoomWidthPx, height: Math.round(zoomWidthPx * ratio) });
      setWidgets([]);
      setRenderedStamp(renderStamp);
      return;
    }
    if (!canvas || !pdfDoc) return;
    let renderTask: pdfjs.RenderTask | null = null;

    void pdfDoc
      .getPage(item.sourceIndex + 1)
      .then(async (page) => {
        if (cancelled) return;
        const rot = normalizePageRotation((page.rotate ?? 0) + item.rotationDelta);
        const baseVp = page.getViewport({ scale: 1, rotation: rot });
        const cssScale = zoomWidthPx / Math.max(1, baseVp.width);
        const cssWidth = Math.round(baseVp.width * cssScale);
        const cssHeight = Math.round(baseVp.height * cssScale);
        setDims({ width: cssWidth, height: cssHeight });
        const reportViewportGeometry = onViewportGeometryRef.current;
        if (reportViewportGeometry && Array.isArray(baseVp.viewBox) && baseVp.viewBox.length === 4 && Array.isArray(baseVp.transform) && baseVp.transform.length === 6) {
          reportViewportGeometry(item.id, {
            viewBox: [baseVp.viewBox[0], baseVp.viewBox[1], baseVp.viewBox[2], baseVp.viewBox[3]],
            rotation: rot,
            width: baseVp.width,
            height: baseVp.height,
            transform: [
              baseVp.transform[0],
              baseVp.transform[1],
              baseVp.transform[2],
              baseVp.transform[3],
              baseVp.transform[4],
              baseVp.transform[5],
            ],
          });
        }

        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const renderVp = page.getViewport({ scale: cssScale * dpr, rotation: rot });
        const ctx = canvas.getContext("2d");
        if (ctx) {
          canvas.width = Math.max(1, Math.floor(renderVp.width));
          canvas.height = Math.max(1, Math.floor(renderVp.height));
          renderTask = page.render({ canvas, canvasContext: ctx, viewport: renderVp });
          await renderTask.promise;
        }
        if (cancelled) return;

        // Extract AcroForm widget coordinates on source pages.
        if (item.origin === "source" && formFieldsByName.size > 0) {
          try {
            const annots = await page.getAnnotations();
            if (cancelled) return;
            const cssVp = page.getViewport({ scale: cssScale, rotation: rot });
            const found: WidgetRect[] = [];
            for (const a of annots as Array<Record<string, unknown>>) {
              const fieldName = typeof a.fieldName === "string" ? a.fieldName : "";
              if (!fieldName || !formFieldsByName.has(fieldName) || !Array.isArray(a.rect)) continue;
              const r = a.rect as number[];
              const [vx1, vy1] = cssVp.convertToViewportPoint(r[0] ?? 0, r[1] ?? 0);
              const [vx2, vy2] = cssVp.convertToViewportPoint(r[2] ?? 0, r[3] ?? 0);
              const left = Math.min(vx1, vx2);
              const top = Math.min(vy1, vy2);
              const width = Math.abs(vx2 - vx1);
              const height = Math.abs(vy2 - vy1);
              if (width < 4 || height < 4) continue;
              found.push({
                name: fieldName,
                leftPct: (left / Math.max(1, cssWidth)) * 100,
                topPct: (top / Math.max(1, cssHeight)) * 100,
                widthPct: (width / Math.max(1, cssWidth)) * 100,
                heightPct: (height / Math.max(1, cssHeight)) * 100,
              });
            }
            setWidgets(found);
          } catch {
            setWidgets([]);
          }
        } else {
          setWidgets([]);
        }
        if (typeof page.getTextContent === "function") {
          try {
            const textContent = await page.getTextContent();
            if (!cancelled && Array.isArray(textContent?.items)) {
              const runs: PdfTextRun[] = [];
              const vpTransform = Array.isArray(baseVp.transform) ? baseVp.transform : [1, 0, 0, -1, 0, baseVp.height];
              const vpW = Math.max(1, baseVp.width);
              const vpH = Math.max(1, baseVp.height);
              for (const rawItem of textContent.items) {
                const it = rawItem as { str?: string; transform?: number[]; width?: number; height?: number };
                const str = (it.str ?? "").trim();
                if (!str || !Array.isArray(it.transform) || it.transform.length < 6) continue;
                const tx = mulAffine(vpTransform, it.transform);
                const h = Math.max(8, Math.hypot(tx[2], tx[3]) || it.height || 10);
                const w = Math.max(12, it.width || str.length * 5);
                // Along the words and up from them, however the page is turned.
                const along = Math.hypot(tx[0], tx[1]) || 1;
                const up = Math.hypot(tx[2], tx[3]) || 1;
                const ends = [tx[4], tx[4] + (tx[0] / along) * w, tx[4] + (tx[2] / up) * h, tx[4] + (tx[0] / along) * w + (tx[2] / up) * h];
                const sides = [tx[5], tx[5] + (tx[1] / along) * w, tx[5] + (tx[3] / up) * h, tx[5] + (tx[1] / along) * w + (tx[3] / up) * h];
                const nx = Math.max(0, Math.min(1, Math.min(...ends) / vpW));
                const ny = Math.max(0, Math.min(1, Math.min(...sides) / vpH));
                runs.push({
                  x: nx,
                  y: ny,
                  width: Math.max(0.01, Math.min(1 - nx, (Math.max(...ends) - Math.min(...ends)) / vpW)),
                  height: Math.max(0.005, Math.min(1 - ny, (Math.max(...sides) - Math.min(...sides)) / vpH)),
                  str,
                });
              }
              pageTextRunsRef.current = runs;
              elementsRef.current = { words: textElementsOf(runs, vpH / vpW), pictures: [], asked: false };
            }
          } catch {
            pageTextRunsRef.current = [];
          }
        } else {
          pageTextRunsRef.current = [];
        }
        if (typeof page.cleanup === "function") {
          page.cleanup();
        }
        if (!cancelled && ctx) setRenderedStamp(renderStamp);
      })
      .catch(() => {
        // Ignore aborted renders during rapid zoom/page switching.
      });

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [pdfDoc, item.origin, item.sourceIndex, item.rotationDelta, zoomWidthPx, formFieldsByName, renderStamp]);

  const normPoint = (event: React.MouseEvent<HTMLDivElement>): PdfPoint => {
    const rect = sheetRef.current?.getBoundingClientRect();
    const w = rect && rect.width > 0 ? rect.width : dims.width;
    const h = rect && rect.height > 0 ? rect.height : dims.height;
    const left = rect && rect.width > 0 ? rect.left : 0;
    const top = rect && rect.height > 0 ? rect.top : 0;
    if (w <= 0 || h <= 0) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(1, (event.clientX - left) / w)),
      y: Math.max(0, Math.min(1, (event.clientY - top) / h)),
    };
  };

  const captureQuoteInRect = (rx: number, ry: number, rw: number, rh: number): string | undefined => {
    const x2 = rx + rw;
    const y2 = ry + rh;
    const hits = pageTextRunsRef.current.filter(
      (r) => r.x < x2 && r.x + r.width > rx && r.y < y2 && r.y + r.height > ry,
    );
    if (hits.length === 0) return undefined;
    const joined = hits.map((h) => h.str).join(" ").trim();
    return joined ? joined.slice(0, 500) : undefined;
  };

  const elementUnder = (at: PdfPoint) =>
    elementAt([...elementsRef.current.words, ...elementsRef.current.pictures], at.x, at.y);

  /** Reading where the pictures stand costs a round trip, so it waits until the pointer is on the page. */
  const findPictures = () => {
    const known = elementsRef.current;
    if (known.asked || !pdfDoc || item.origin === "blank" || !known.words.length && renderedStamp !== renderStamp) return;
    known.asked = true;
    void pdfDoc.getPage(item.sourceIndex + 1).then(async (page) => {
      const viewport = page.getViewport({ scale: 1, rotation: normalizePageRotation((page.rotate ?? 0) + item.rotationDelta) });
      known.pictures = pictureElementsOf(await page.getOperatorList(), pdfjs.OPS, viewport);
    }).catch(() => {
      // The words can still be pointed at, and any area can be drawn.
    });
  };

  const pickElement = ({ rect, quote }: PdfPageElement) => onPick?.({
    pageId: item.id, words: false, lines: [rect],
    selection: { ...selectionPage(item, displayNumber), rect, ...(quote ? { quote: quote.slice(0, 8000) } : {}) },
  });

  const commentOnArea = (rect: { x: number; y: number; width: number; height: number }) => {
    const quote = captureQuoteInRect(rect.x, rect.y, rect.width, rect.height);
    onPick?.(null);
    onStartCommentAnchor?.(
      { ...createPdfCommentAnchorPage(item, displayNumber), ...rect, ...(quote ? { quote } : {}) },
      pictureOfPdfArea({ doc: pdfDoc, item, area: rect, annotations, name: `Page ${displayNumber} area.png` }).catch(() => null),
    );
  };

  // The button may be let go outside the page.
  const readSelection = useCallback(() => {
    const sheet = sheetRef.current;
    const selected = sheet && selectedPdfText(sheet);
    if (!selected) return false;
    onPick?.({
      pageId: item.id, words: true, lines: selected.lines,
      selection: { ...selectionPage(item, displayNumber), rect: rectAround(selected.lines), quote: selected.quote.slice(0, 8000) },
    });
    return true;
  }, [displayNumber, item, onPick]);

  const drawingToolActive =
    editable &&
    !saving &&
    (activeTool === "highlight" || activeTool === "whiteout" || activeTool === "draw" || activeTool === "note" || activeTool === "text");
  const selecting = !saving && activeTool === "select" && Boolean(onPick);
  const wordsActive = !saving && activeTool === "words" && Boolean(onPick);
  const highlighting = drawingToolActive && activeTool === "highlight" && Boolean(onHighlightLines);
  const areaActive = !saving && activeTool === "area" && Boolean(onStartCommentAnchor);
  const overlayInteractive = drawingToolActive || selecting || wordsActive || areaActive;

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!overlayInteractive || event.button !== 0) return;
    if (
      (event.target as HTMLElement).closest(
        ".pdf-ann-note, .pdf-ann-text, .pdf-ann-del, .pdf-form-field, .pdf-sug-anchor, .pdf-sug-pinned-card, .pdf-sug-controls, .pdf-mark-pin, button, input, select, textarea",
      )
    ) {
      return;
    }
    onSelectPage();
    const pt = normPoint(event);
    setPointed(null);
    if (highlighting && isPdfText(event.target)) {
      window.addEventListener("pointerup", () => {
        const selected = sheetRef.current && selectedPdfText(sheetRef.current);
        if (!selected) return;
        onHighlightLines?.(item.id, selected.lines);
        clearBrowserSelection();
      }, { once: true });
      return;
    }
    if (wordsActive) {
      onPick?.(null);
      window.addEventListener("pointerup", () => window.setTimeout(readSelection), { once: true });
      return;
    }
    if (selecting) {
      onPick?.(null);
      if (event.pointerType === "touch") return;
      if (isPdfText(event.target) && !event.shiftKey) {
        const from = { x: event.clientX, y: event.clientY };
        window.addEventListener("pointerup", (end) => {
          // The browser clears an old selection only after the button is up.
          window.setTimeout(() => {
            const moved = Math.hypot(end.clientX - from.x, end.clientY - from.y) > 4;
            if (readSelection() || moved) return;
            const element = elementUnder(pt);
            if (element) pickElement(element);
          });
        }, { once: true });
        return;
      }
      event.preventDefault();
      clearBrowserSelection();
      event.currentTarget.closest<HTMLElement>("[tabindex]")?.focus({ preventScroll: true });
    }
    if (drawingToolActive && activeTool === "note") {
      onAddAnnotation({
        id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        pageId: item.id,
        kind: "note",
        x: Math.min(0.74, pt.x),
        y: Math.min(0.86, pt.y),
        text: "Review note",
      });
      return;
    }
    if (drawingToolActive && activeTool === "text") {
      onAddAnnotation({
        id: `txt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        pageId: item.id,
        kind: "text",
        x: Math.min(0.7, pt.x),
        y: Math.min(0.88, pt.y),
        width: 0.28,
        height: 0.06,
        text: "Overlay text",
        fontSize: 12,
      });
      return;
    }
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Synthetic pointer events in tests may not support capture.
    }
    if (drawingToolActive && activeTool === "draw") {
      setLiveStroke([pt]);
    } else {
      setDragBox({ x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y, shiftKey: event.shiftKey });
    }
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (liveStroke) {
      const pt = normPoint(event);
      setLiveStroke((prev) => (prev ? [...prev, pt] : [pt]));
    } else if (dragBox) {
      const pt = normPoint(event);
      setDragBox((prev) => (prev ? { ...prev, x2: pt.x, y2: pt.y } : null));
    } else if (selecting && event.pointerType !== "touch" && !event.buttons) {
      findPictures();
      const element = elementUnder(normPoint(event));
      if (element !== pointed) setPointed(element);
    }
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (saving) {
      setLiveStroke(null);
      setDragBox(null);
      return;
    }
    if (liveStroke) {
      if (liveStroke.length >= 2) {
        onAddAnnotation({
          id: `draw-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          pageId: item.id,
          kind: "draw",
          points: liveStroke,
          strokeWidth: 2,
        });
      }
      setLiveStroke(null);
      return;
    }
    if (dragBox) {
      const endPt = normPoint(event);
      const x2 =
        dragBox.x2 !== dragBox.x1 || dragBox.y2 !== dragBox.y1
          ? dragBox.x2
          : endPt.x;
      const y2 =
        dragBox.x2 !== dragBox.x1 || dragBox.y2 !== dragBox.y1
          ? dragBox.y2
          : endPt.y;
      const dx = Math.abs(x2 - dragBox.x1);
      const dy = Math.abs(y2 - dragBox.y1);
      if (selecting || areaActive) {
        setDragBox(null);
        if (dx >= 0.015 || dy >= 0.01) {
          const x = Math.min(dragBox.x1, x2);
          const y = Math.min(dragBox.y1, y2);
          commentOnArea({ x, y, width: Math.min(1 - x, Math.max(0.02, dx)), height: Math.min(1 - y, Math.max(0.015, dy)) });
          return;
        }
        const element = elementUnder({ x: dragBox.x1, y: dragBox.y1 });
        if (selecting) {
          if (element) pickElement(element);
          return;
        }
        const rect = element?.rect ?? {
          x: Math.max(0, Math.min(0.76, dragBox.x1 - 0.02)), y: Math.max(0, Math.min(0.94, dragBox.y1 - 0.015)), width: 0.22, height: 0.04,
        };
        const quote = element ? element.quote : captureQuoteInRect(rect.x, rect.y, rect.width, rect.height);
        onStartCommentAnchor?.({ ...createPdfCommentAnchorPage(item, displayNumber), ...rect, ...(quote ? { quote } : {}) });
        return;
      }

      const x = Math.min(dragBox.x1, x2);
      const y = Math.min(dragBox.y1, y2);
      const width = Math.max(0.06, dx);
      const height = Math.max(0.025, dy);
      if (activeTool === "highlight") {
        onAddAnnotation({
          id: `hl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          pageId: item.id,
          kind: "highlight",
          x,
          y,
          width,
          height,
          swatch: highlightSwatch,
        });
      } else if (activeTool === "whiteout") {
        onAddAnnotation({
          id: `wo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          pageId: item.id,
          kind: "whiteout",
          x,
          y,
          width,
          height,
        });
      }
      setDragBox(null);
    }
  };

  const drawAnns = annotations.filter((a): a is Extract<PdfAnnotation, { kind: "draw" }> => a.kind === "draw");

  return (
    <div
      ref={(el) => {
        sheetRef.current = el;
        registerPageEl(item.id, el);
      }}
      className="pdf-sheet-wrap"
      data-pdf-page-id={item.id}
      data-pdf-page-number={displayNumber}
      data-pdf-rotation={item.rotationDelta}
      data-pdf-capture-ready={renderedStamp === renderStamp}
      role="document"
      style={{ width: `${dims.width}px`, height: `${dims.height}px` }}
      data-selecting={selecting || highlighting || wordsActive ? "" : undefined}
      data-words={wordsActive || highlighting ? "" : undefined}
      onClick={(event) => {
        onSelectPage();
        // A tap has no pointer before it that could show what lies under it.
        if (selecting && (event.nativeEvent as PointerEvent).pointerType === "touch" && event.target instanceof Element && !event.target.closest("button, input, select, textarea")) {
          const element = elementUnder(normPoint(event));
          if (element) pickElement(element);
        }
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerLeave={() => setPointed(null)}
    >
      {item.origin === "blank" ? (
        <div className="pdf-sheet-blank">Blank page {displayNumber}</div>
      ) : (
        <canvas
          ref={canvasRef}
          className="pdf-sheet-canvas"
          aria-label={displayNumber === 1 ? `${title} first page` : `${title} page ${displayNumber}`}
        />
      )}

      <PdfTextLayer doc={pdfDoc} item={item} width={zoomWidthPx} />

      {/* Search hit highlights */}
      {searchHits.length > 0 ? (
        <div className="pdf-search-layer" aria-hidden="true">
          {searchHits.map((hit, idx) => (
            <div
              key={`${hit.pageId}-hit-${idx}`}
              className={`pdf-search-hit${hitOffset + idx === currentHitIndex ? " is-current" : ""}`}
              style={{
                left: `${hit.leftPct}%`,
                top: `${hit.topPct}%`,
                width: `${hit.widthPct}%`,
                height: `${hit.heightPct}%`,
              }}
            />
          ))}
        </div>
      ) : null}

      {/* Freehand SVG ink strokes */}
      {drawAnns.length > 0 || liveStroke ? (
        <svg className="pdf-draw-svg" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
          {drawAnns.map((d) => (
            <polyline
              key={d.id}
              className="pdf-draw-path"
              strokeWidth={d.strokeWidth * 1.4}
              points={d.points.map((p) => `${(p.x * 1000).toFixed(1)},${(p.y * 1000).toFixed(1)}`).join(" ")}
            />
          ))}
          {liveStroke ? (
            <polyline
              className="pdf-draw-path is-live"
              strokeWidth={3}
              points={liveStroke.map((p) => `${(p.x * 1000).toFixed(1)},${(p.y * 1000).toFixed(1)}`).join(" ")}
            />
          ) : null}
        </svg>
      ) : null}

      {/* Interactive overlay layer */}
      <div
        className={`pdf-overlay-layer${drawingToolActive && !highlighting || areaActive ? " is-drawing" : ""}`}
      >
        {pointed && !dragBox && (!pick || pick.words || !isInside(pick.selection.rect, pointed.rect.x, pointed.rect.y, 0.001)) ? (
          <div className="pdf-element-outline" style={outlineOf(pointed.rect)} aria-hidden="true" />
        ) : null}
        {/* The browser shows selected words itself until the focus moves on. */}
        {pick?.pageId === item.id ? pick.lines.map((line, index) => (
          <div key={index} className={pick.words ? "pdf-picked-words" : "pdf-select-region"} style={pick.words ? placeOf(line) : outlineOf(line)} aria-hidden="true" />
        )) : null}

        {/* Live drag preview box */}
        {dragBox ? (
          <div
            className={
              `pdf-live-drag-box ${activeTool === "whiteout"
                ? "pdf-ann-whiteout"
                : activeTool === "select" || activeTool === "area"
                  ? "pdf-select-region"
                  : `pdf-ann-highlight is-${highlightSwatch}`}`
            }
            style={{
              left: `${Math.min(dragBox.x1, dragBox.x2) * 100}%`,
              top: `${Math.min(dragBox.y1, dragBox.y2) * 100}%`,
              width: `${Math.max(0.01, Math.abs(dragBox.x2 - dragBox.x1)) * 100}%`,
              height: `${Math.max(0.01, Math.abs(dragBox.y2 - dragBox.y1)) * 100}%`,
            }}
          />
        ) : null}

        {/* Persisted beside-mark comment pins (always visible, bound via unified page identity) */}
        <PdfPageMarksLayer
          pageNumber={displayNumber}
          pageItem={item}
          marks={marks}
          activeMarkId={activeMarkId}
          draftAnchor={draftAnchor}
          onSelectMark={onSelectMark ?? noop}
        />

        {/* Tracked AI suggestions (always visible, bound to stable original page identity) */}
        <PdfTrackedSuggestionsOverlay
          pageNumber={item.origin === "source" ? item.sourceIndex + 1 : null}
          suggestions={suggestions}
          currentBaseHash={currentBaseHash}
          busy={suggestionsBusy}
          activeSuggestionId={activeSuggestionId}
          onAccept={onAcceptSuggestion ?? noop}
          onReject={onRejectSuggestion ?? noop}
          onFollowUp={onFollowUpSuggestion ?? noop}
        />

        {/* AcroForm widgets */}
        {widgets.map((w) => {
          const meta = formFieldsByName.get(w.name);
          if (!meta) return null;
          const val = formValues[w.name] ?? meta.value;
          const disabled = !editable || saving || meta.readOnly;
          const style = {
            left: `${w.leftPct}%`,
            top: `${w.topPct}%`,
            width: `${w.widthPct}%`,
            height: `${w.heightPct}%`,
          };
          if (meta.kind === "checkbox") {
            return (
              <input
                key={w.name}
                type="checkbox"
                className="pdf-form-field"
                aria-label={w.name}
                style={style}
                disabled={disabled}
                checked={Boolean(val)}
                onChange={(e) => onFormChange(w.name, e.target.checked)}
              />
            );
          }
          if (meta.kind === "dropdown" && meta.options?.length) {
            return (
              <select
                key={w.name}
                className="pdf-form-field"
                aria-label={w.name}
                style={style}
                disabled={disabled}
                value={String(val)}
                onChange={(e) => onFormChange(w.name, e.target.value)}
              >
                {meta.options.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
              </select>
            );
          }
          return (
            <input
              key={w.name}
              type="text"
              className="pdf-form-field"
              aria-label={w.name}
              style={style}
              disabled={disabled}
              value={String(val)}
              onChange={(e) => onFormChange(w.name, e.target.value)}
            />
          );
        })}

        {/* Persisted highlights, whiteout, notes, text overlays, signatures */}
        {annotations.map((ann) => {
          if (ann.kind === "highlight") {
            return (
              <div
                key={ann.id}
                className={`pdf-ann-highlight is-${ann.swatch}`}
                style={{
                  left: `${ann.x * 100}%`,
                  top: `${ann.y * 100}%`,
                  width: `${ann.width * 100}%`,
                  height: `${ann.height * 100}%`,
                }}
              >
                {editable ? (
                  <button
                    type="button"
                    className="pdf-ann-del"
                    disabled={saving}
                    aria-label="Remove highlight"
                    onClick={() => onDeleteAnnotation(ann.id)}
                  >
                    ×
                  </button>
                ) : null}
              </div>
            );
          }
          if (ann.kind === "whiteout") {
            return (
              <div
                key={ann.id}
                className="pdf-ann-whiteout"
                title="Whiteout visual cover (does not strip underlying text)"
                style={{
                  left: `${ann.x * 100}%`,
                  top: `${ann.y * 100}%`,
                  width: `${ann.width * 100}%`,
                  height: `${ann.height * 100}%`,
                }}
              >
                {editable ? (
                  <button
                    type="button"
                    className="pdf-ann-del"
                    disabled={saving}
                    aria-label="Remove whiteout"
                    onClick={() => onDeleteAnnotation(ann.id)}
                  >
                    ×
                  </button>
                ) : null}
              </div>
            );
          }
          if (ann.kind === "note") {
            return (
              <div
                key={ann.id}
                className="pdf-ann-note"
                style={{ left: `${ann.x * 100}%`, top: `${ann.y * 100}%` }}
              >
                {editable ? (
                  <>
                    <button
                      type="button"
                      className="pdf-ann-del"
                      disabled={saving}
                      aria-label="Remove note"
                      onClick={() => onDeleteAnnotation(ann.id)}
                    >
                      ×
                    </button>
                    <textarea
                      rows={2}
                      disabled={saving}
                      value={ann.text}
                      aria-label="Sticky note text"
                      onChange={(e) => onUpdateAnnotationText(ann.id, e.target.value)}
                    />
                  </>
                ) : (
                  <span>{ann.text}</span>
                )}
              </div>
            );
          }
          if (ann.kind === "text") {
            return (
              <div
                key={ann.id}
                className="pdf-ann-text"
                style={{
                  left: `${ann.x * 100}%`,
                  top: `${ann.y * 100}%`,
                  width: `${ann.width * 100}%`,
                }}
              >
                {editable ? (
                  <>
                    <button
                      type="button"
                      className="pdf-ann-del"
                      disabled={saving}
                      aria-label="Remove text box"
                      onClick={() => onDeleteAnnotation(ann.id)}
                    >
                      ×
                    </button>
                    <textarea
                      rows={2}
                      disabled={saving}
                      value={ann.text}
                      aria-label="Overlay text"
                      onChange={(e) => onUpdateAnnotationText(ann.id, e.target.value)}
                    />
                  </>
                ) : (
                  <span>{ann.text}</span>
                )}
              </div>
            );
          }
          if (ann.kind === "signature") {
            return (
              <div
                key={ann.id}
                className="pdf-ann-sig"
                style={{
                  left: `${ann.x * 100}%`,
                  top: `${ann.y * 100}%`,
                  width: `${ann.width * 100}%`,
                  height: `${ann.height * 100}%`,
                }}
              >
                <img src={ann.pngDataUrl} alt={ann.label} />
                {editable ? (
                  <button
                    type="button"
                    className="pdf-ann-del"
                    disabled={saving}
                    aria-label="Remove signature"
                    onClick={() => onDeleteAnnotation(ann.id)}
                  >
                    ×
                  </button>
                ) : null}
              </div>
            );
          }
          return null;
        })}
      </div>
    </div>
  );
}
