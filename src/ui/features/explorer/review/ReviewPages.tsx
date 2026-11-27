import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent } from "react";
import {
  anchorStyle,
  closestTarget,
  dragAnchor,
  noteAnchor,
  pointInPage,
  type Point,
} from "./reviewGeometry";
import {
  ReviewPdfPage,
  useReviewHtml,
  useReviewPdf,
  type PageMeasure,
  type HtmlCapture,
  type FrozenTarget,
} from "./ReviewMedia";
import { HtmlTextReplacement } from "./HtmlTextReplacement";
import { PdfTextReplacement } from "./PdfTextReplacement";
import { TextRunEditor } from "./TextRunEditor";
import type { ReviewAnchor, ReviewCanvasRenderProps } from "./reviewTypes";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";
import "./ReviewPages.css";

export interface ReviewPagesProps extends ReviewCanvasRenderProps {
  kind: "pdf" | "image" | "html";
  dataUrl: string;
  filePath: string;
  projectRoot: string | null;
  texts: Record<string, string>;
}

export function ReviewPages(props: ReviewPagesProps) {
  const { kind, dataUrl, filePath, onPageCount, zoom, jumpTo, notes } = props;
  const scroll = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(680);
  const [active, setActive] = useState(1);
  const lastJump = useRef<number | null>(null);
  const edited = useMemo(
    () => ({
      ...props.texts,
      ...Object.fromEntries(props.pendingEdits.map((p) => [p.key, p.after])),
    }),
    [props.texts, props.pendingEdits],
  );
  const doc = useReviewPdf(kind === "pdf" ? dataUrl : null);
  const html = useReviewHtml(kind === "html" ? dataUrl : null, filePath);
  const count = kind === "pdf" ? (doc?.pdf?.numPages ?? 0) : 1;
  const error = doc?.error || html?.error;
  useEffect(() => {
    onPageCount(count);
  }, [count, onPageCount]);
  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const fit = () => setAvailable(Math.max(96, element.clientWidth - 44));
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    setActive(1);
    if (scroll.current) scroll.current.scrollTop = 0;
  }, [filePath]);
  useEffect(() => {
    if (!jumpTo) {
      lastJump.current = null;
      return;
    }
    if (lastJump.current === jumpTo.serial) return;
    const note = notes.find((n) => n.id === jumpTo.id);
    if (!note) return;
    if (count > 0 && note.anchor.page > count) {
      lastJump.current = jumpTo.serial;
      return;
    }
    const page = scroll.current?.querySelector<HTMLElement>(
      `[data-review-page="${note.anchor.page}"]`,
    );
    if (!page || !scroll.current) return;
    lastJump.current = jumpTo.serial;
    scroll.current.scrollTop +=
      page.getBoundingClientRect().top -
      scroll.current.getBoundingClientRect().top +
      page.clientHeight * note.anchor.y -
      90;
  }, [jumpTo, notes, count]);
  const setPage = (number: number) => {
    const page = scroll.current?.querySelector<HTMLElement>(
      `[data-review-page="${number}"]`,
    );
    if (page && scroll.current) {
      scroll.current.scrollTop +=
        page.getBoundingClientRect().top -
        scroll.current.getBoundingClientRect().top -
        22;
      setActive(number);
    }
  };
  const pageNumbers = Array.from({ length: count }, (_, i) => i + 1);
  const displayWidth = Math.min(available, kind === "pdf" ? 770 : 1050) * zoom;
  const activeNote = props.activeNoteId
    ? notes.find((n) => n.id === props.activeNoteId)
    : undefined;
  const detachedCard = Boolean(
    props.card &&
      !props.draftAnchor &&
      activeNote &&
      count > 0 &&
      activeNote.anchor.page > count,
  );
  return (
    <div className="review-media-stage">
      {count > 1 && (
        <nav aria-label="Document pages" className="review-page-thumbs">
          {pageNumbers.map((n) => {
            const number = notes.filter(
              (note) => note.anchor.page === n,
            ).length;
            return (
              <button
                key={n}
                className="review-page-thumb"
                type="button"
                aria-current={active === n ? "page" : undefined}
                title={`Page ${n}`}
                aria-label={`Page ${n}`}
                onClick={() => setPage(n)}
              >
                {n}
                {number > 0 && <small>{number}</small>}
              </button>
            );
          })}
        </nav>
      )}
      <div
        ref={scroll}
        className="review-page-scroll"
        onScroll={() => {
          const sc = scroll.current;
          if (!sc) return;
          const middle = sc.getBoundingClientRect().top + sc.clientHeight / 2;
          let next = 1;
          for (const p of sc.querySelectorAll<HTMLElement>(
            "[data-review-page]",
          )) {
            if (p.getBoundingClientRect().top > middle) break;
            next = Number(p.dataset.reviewPage);
          }
          setActive(next);
        }}
      >
        {error ? (
          <div role="alert" className="review-media-error">
            {error}
          </div>
        ) : (
          <div
            className="review-page-stack"
            aria-busy={kind === "html" ? !html?.capture : count === 0}
          >
            {pageNumbers.map((page) => (
              <ReviewSheet
                key={filePath + ":" + page}
                {...props}
                page={page}
                pdf={doc?.pdf}
                capture={html?.capture}
                displayWidth={displayWidth}
                edited={edited}
              />
            ))}
          </div>
        )}
      </div>
      {detachedCard && (
        <div
          className="review-detached-card-slot"
          data-missing-page={activeNote!.anchor.page}
        >
          {props.card}
        </div>
      )}
    </div>
  );
}

type SheetProps = ReviewPagesProps & {
  page: number;
  displayWidth: number;
  pdf?: PDFDocumentProxy;
  capture?: HtmlCapture;
  edited: Record<string, string>;
};

function ReviewSheet(props: SheetProps) {
  const {
    kind,
    page,
    displayWidth,
    capture,
    edited,
    tool,
    notes,
    activeNoteId,
    draftAnchor,
    onAnchor,
    onOpenNote,
  } = props;
  const [measure, setMeasure] = useState<PageMeasure>({
    width: 640,
    height: kind === "pdf" ? 820 : 400,
    targets: [],
  });
  const [readySource, setReadySource] = useState<string>();
  const [imageError, setImageError] = useState<string>();
  const [hover, setHover] = useState<ReviewAnchor>();
  const [drag, setDrag] = useState<ReviewAnchor>();
  const [editing, setEditing] = useState<{
    anchor: ReviewAnchor;
    value: string;
    original: string;
    version?: number;
  }>();
  const down = useRef<{ id: number; point: Point; hit?: ReviewAnchor }>();
  const editingActive = Boolean(editing?.anchor.key && tool === "edit");
  const onTextEditActive = props.onTextEditActive;
  useEffect(() => {
    if (!editingActive) return;
    onTextEditActive?.(true);
    return () => onTextEditActive?.(false);
  }, [editingActive, onTextEditActive]);
  const bounds = capture ?? measure;
  const mediaReady =
    kind === "html" ? Boolean(capture) : readySource === props.dataUrl;
  const measured = useMemo(
    () => (info: PageMeasure) => {
      setMeasure(info);
      setReadySource(props.dataUrl);
    },
    [props.dataUrl],
  );
  const localNotes = notes.filter((n) => n.anchor.page === page);
  const anchors = new Map(bounds.targets.map((t) => [t.key, t]));
  const locate = (a: ReviewAnchor) => (a.key && anchors.get(a.key)) || a;
  const selected = localNotes.find((n) => n.id === activeNoteId);
  const draft = draftAnchor?.page === page ? draftAnchor : null;
  const current = draft ?? (selected && locate(selected.anchor));
  useEffect(() => {
    setHover(undefined);
    setDrag(undefined);
    setEditing(undefined);
    down.current = undefined;
  }, [props.dataUrl, tool]);
  const point = (e: PointerEvent<HTMLDivElement>) =>
    pointInPage(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect());
  const small = (r: ReviewAnchor) =>
    Math.hypot(
      r.width * displayWidth,
      (r.height * displayWidth * bounds.height) / bounds.width,
    ) < 6;
  const begin = (e: PointerEvent<HTMLDivElement>) => {
    if (!mediaReady || e.button !== 0 || down.current) return;
    const p = point(e),
      hit = closestTarget(bounds.targets, p, tool === "edit");
    if (tool === "edit") {
      if (props.canEditText === false) return;
      if (hit?.quote && hit.key) {
        // The overlay's native focus would blur the newly mounted inline editor.
        e.preventDefault();
        setEditing({
          anchor: hit,
          original:
            props.pendingEdits.find((p) => p.key === hit.key)?.before ??
            props.texts[hit.key] ??
            hit.quote,
          value: edited[hit.key] ?? hit.quote,
          version: props.version,
        });
      }
      return;
    }
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    down.current = { id: e.pointerId, point: p, hit };
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (!mediaReady) return;
    const p = point(e);
    if (!down.current) {
      setHover(closestTarget(bounds.targets, p, tool === "edit"));
      return;
    }
    if (down.current.id !== e.pointerId) return;
    const rect = dragAnchor(page, down.current.point, p);
    if (!small(rect)) {
      setHover(undefined);
      setDrag(rect);
    }
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    const start = down.current;
    if (!start || start.id !== e.pointerId) return;
    const p = point(e);
    const box = dragAnchor(page, start.point, p);
    down.current = undefined;
    setHover(undefined);
    setDrag(undefined);
    if (!small(box) && box.width > 0 && box.height > 0) {
      onAnchor(box);
      return;
    }
    const marked = localNotes.find((n) =>
      closestTarget([locate(n.anchor)], p, false),
    );
    if (marked) {
      onOpenNote(marked.id);
      return;
    }
    onAnchor(
      start.hit
        ? noteAnchor(
            start.hit,
            start.hit.key
              ? (edited[start.hit.key] ?? start.hit.quote)
              : start.hit.quote,
          )
        : dragAnchor(
            page,
            [p[0] - 0.045, p[1] - 0.025],
            [p[0] + 0.045, p[1] + 0.025],
          ),
    );
  };
  let cardPosition;
  if (current) {
    const right = (current.x + current.width) * displayWidth + 10;
    const left = current.x * displayWidth - 310;
    if (right + 300 <= displayWidth || left >= 0) {
      cardPosition = {
        left: right + 300 <= displayWidth ? right : left,
        top: current.y * 100 + "%",
      };
    } else {
      cardPosition = {
        left: `clamp(0px, ${current.x * 100}%, max(0px, 100% - 302px))`,
        top: `calc(${(current.y + current.height) * 100}% + 9px)`,
      };
    }
  }
  return (
    <section
      className={`review-sheet review-sheet-${kind}`}
      data-review-page={page}
      aria-label={`Review page ${page}`}
      style={{
        width: displayWidth,
        aspectRatio: `${bounds.width} / ${bounds.height}`,
      }}
    >
      {kind === "image" && (
        <img
          className="review-page-source"
          alt={props.filePath.split(/[\\/]/).pop()}
          src={props.dataUrl}
          onError={() => setImageError(props.dataUrl)}
          onLoad={(e) =>
            measured({
              width: e.currentTarget.naturalWidth,
              height: e.currentTarget.naturalHeight,
              targets: [],
            })
          }
        />
      )}
      {kind === "image" && imageError === props.dataUrl && (
        <span role="alert">Image could not be decoded.</span>
      )}
      {kind === "html" && capture && (
        <img
          className="review-page-source"
          alt="Mock-up page"
          src={capture.image}
        />
      )}
      {kind === "pdf" && props.pdf && (
        <ReviewPdfPage
          pdf={props.pdf}
          page={page}
          width={displayWidth}
          onMeasure={measured}
        />
      )}
      {bounds.targets.map((t: FrozenTarget) => {
        if (!t.key || !Object.hasOwn(edited, t.key)) return null;
        if (kind === "pdf")
          return (
            <PdfTextReplacement
              key={t.key}
              target={t}
              page={bounds}
              value={edited[t.key]}
            />
          );
        return (
          <HtmlTextReplacement
            key={t.key}
            target={t}
            value={edited[t.key]}
            fontSize={Math.max(
              0.1,
              ((t.fontSize ?? t.height * bounds.height * 0.85) * displayWidth) /
                bounds.width,
            )}
          />
        );
      })}
      <div
        className={`review-page-overlay tool-${tool}`}
        role="group"
        tabIndex={mediaReady ? 0 : -1}
        aria-busy={!mediaReady}
        aria-label={`Review selections on page ${page}`}
        onPointerDown={begin}
        onPointerMove={move}
        onPointerUp={end}
        onPointerLeave={() => setHover(undefined)}
        onPointerCancel={() => {
          down.current = undefined;
          setDrag(undefined);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            down.current = undefined;
            setDrag(undefined);
          }
          if (e.key === "Enter" && mediaReady && tool === "note") {
            e.preventDefault();
            onAnchor(dragAnchor(page, [0.455, 0.475], [0.545, 0.525]));
          }
        }}
      />
      {localNotes.map((note) => {
        const a = locate(note.anchor);
        return (
          <div
            key={note.id}
            className="review-page-mark-group"
            data-selected={note.id === activeNoteId}
            data-resolved={note.resolved}
            data-outdated={note.outdated}
            data-working={note.state === "working"}
            data-ready={note.state === "ready"}
          >
            <div className="review-page-mark" style={anchorStyle(a)} />
            <button
              type="button"
              data-review-pin={note.id}
              className="review-page-pin"
              aria-label={`Note ${note.number}`}
              title={`Note ${note.number}`}
              onClick={() => onOpenNote(note.id)}
              style={{ left: a.x * 100 + "%", top: a.y * 100 + "%" }}
            >
              {note.state === "ready" ? "✓" : note.number}
            </button>
          </div>
        );
      })}
      {(hover || drag || draft) && (
        <div
          className="review-page-mark preview"
          data-draft={Boolean(drag || draft)}
          style={anchorStyle(drag ?? draft ?? hover!)}
        />
      )}
      {draft && (
        <span
          className="review-page-pin review-pin-draft"
          aria-hidden="true"
          style={{ left: draft.x * 100 + "%", top: draft.y * 100 + "%" }}
        >
          {Math.max(0, ...notes.map((note) => note.number)) + 1}
        </span>
      )}
      {current && props.card && (
        <div className="review-page-card-slot" style={cardPosition}>
          {props.card}
        </div>
      )}
      {editing?.anchor.key && tool === "edit" && (
        <TextRunEditor
          key={editing.anchor.key}
          anchor={editing.anchor}
          original={editing.original}
          value={editing.value}
          version={editing.version}
          onCommit={props.onTextEdit}
          onClose={() => setEditing(undefined)}
        />
      )}
    </section>
  );
}
