import { useEffect, useRef, useState } from "react";
import type * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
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
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    const canvas = canvasRef.current;
    if (!canvas || !pdfDoc || item.origin === "blank") return;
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
  }, [pdfDoc, item.origin, item.sourceIndex, item.rotationDelta]);

  return (
    <div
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
      </div>
      <div className="pdf-thumb-foot">
        <span className="pdf-thumb-num">
          {displayNumber}
          {item.rotationDelta ? ` · ${item.rotationDelta}°` : ""}
        </span>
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
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const onViewportGeometryRef = useRef(onViewportGeometry);
  onViewportGeometryRef.current = onViewportGeometry;
  const [dims, setDims] = useState<{ width: number; height: number }>({
    width: zoomWidthPx,
    height: Math.round(zoomWidthPx * (792 / 612)),
  });
  const [widgets, setWidgets] = useState<WidgetRect[]>([]);
  const [dragBox, setDragBox] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [liveStroke, setLiveStroke] = useState<PdfPoint[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    const canvas = canvasRef.current;
    if (item.origin === "blank") {
      const portrait = item.rotationDelta === 0 || item.rotationDelta === 180;
      const ratio = portrait ? 792 / 612 : 612 / 792;
      setDims({ width: zoomWidthPx, height: Math.round(zoomWidthPx * ratio) });
      setWidgets([]);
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
        if (typeof page.cleanup === "function") {
          page.cleanup();
        }
      })
      .catch(() => {
        // Ignore aborted renders during rapid zoom/page switching.
      });

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [pdfDoc, item.origin, item.sourceIndex, item.rotationDelta, zoomWidthPx, formFieldsByName]);

  const normPoint = (event: React.PointerEvent<HTMLDivElement>): PdfPoint => {
    const rect = sheetRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    return {
      x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
    };
  };

  const drawingToolActive =
    editable &&
    !saving &&
    (activeTool === "highlight" || activeTool === "whiteout" || activeTool === "draw" || activeTool === "note" || activeTool === "text");

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drawingToolActive || event.button !== 0) return;
    if ((event.target as HTMLElement).closest(".pdf-ann-note, .pdf-ann-text, .pdf-ann-del, .pdf-form-field")) {
      return;
    }
    onSelectPage();
    const pt = normPoint(event);
    if (activeTool === "note") {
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
    if (activeTool === "text") {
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
    event.currentTarget.setPointerCapture(event.pointerId);
    if (activeTool === "draw") {
      setLiveStroke([pt]);
    } else {
      setDragBox({ x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y });
    }
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (liveStroke) {
      const pt = normPoint(event);
      setLiveStroke((prev) => (prev ? [...prev, pt] : [pt]));
    } else if (dragBox) {
      const pt = normPoint(event);
      setDragBox((prev) => (prev ? { ...prev, x2: pt.x, y2: pt.y } : null));
    }
  };

  const handlePointerUp = () => {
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
      const x = Math.min(dragBox.x1, dragBox.x2);
      const y = Math.min(dragBox.y1, dragBox.y2);
      const width = Math.max(0.06, Math.abs(dragBox.x2 - dragBox.x1));
      const height = Math.max(0.025, Math.abs(dragBox.y2 - dragBox.y1));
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
      data-pdf-rotation={item.rotationDelta}
      role="document"
      style={{ width: `${dims.width}px`, height: `${dims.height}px` }}
      onClick={onSelectPage}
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
              className="pdf-draw-path"
              strokeWidth={3}
              points={liveStroke.map((p) => `${(p.x * 1000).toFixed(1)},${(p.y * 1000).toFixed(1)}`).join(" ")}
            />
          ) : null}
        </svg>
      ) : null}

      {/* Interactive overlay layer */}
      <div
        className={`pdf-overlay-layer${drawingToolActive ? " is-drawing" : ""}`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      >
        {/* Live drag preview box */}
        {dragBox ? (
          <div
            className={
              activeTool === "whiteout"
                ? "pdf-ann-whiteout"
                : `pdf-ann-highlight is-${highlightSwatch}`
            }
            style={{
              left: `${Math.min(dragBox.x1, dragBox.x2) * 100}%`,
              top: `${Math.min(dragBox.y1, dragBox.y2) * 100}%`,
              width: `${Math.max(0.01, Math.abs(dragBox.x2 - dragBox.x1)) * 100}%`,
              height: `${Math.max(0.01, Math.abs(dragBox.y2 - dragBox.y1)) * 100}%`,
            }}
          />
        ) : null}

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
