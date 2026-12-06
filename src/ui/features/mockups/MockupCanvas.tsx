import { type ReactNode, useEffect, useRef, useState } from "react";
import { anchorStyle } from "@/ui/features/explorer/review/reviewGeometry";
import { ReviewFloatingCardSlot } from "@/ui/features/explorer/review/ReviewFloatingCardSlot";
import { TextRunEditor } from "@/ui/features/explorer/review/TextRunEditor";
import type { ReviewAnchor, ReviewCanvasRenderProps } from "@/ui/features/explorer/review/reviewTypes";
import "@/ui/features/explorer/review/ReviewPages.css";

// T-332 (C47 N1): the mock-up canvas for the review layer. The mock-up is shown live in a webview
// at its full page height, so the canvas scrolls rather than the page, and pins and marks sit over
// it in page fractions, as on a review sheet. Lens's isolated-world picker (electron/mockupPicker.cjs)
// reports the page size and, on click, the element's review key, quote and rect.

export type MockupCanvasProps = ReviewCanvasRenderProps & {
  path: string;
  name: string;
  url: string;
  partition: string;
  /** Text runs of the shown version by review key: the ones Edit text can change. */
  texts: Record<string, string>;
  /** Whether clicking picks an element (`true`, default) or passes through to the page (`false`). */
  picking?: boolean;
  /** Called when switching to Edit text while Look mode is active. */
  onRequirePicking?: () => void;
  /** Optional floating controls rendered inside `.mockups-stage`. */
  overlay?: ReactNode;
};

type WebviewElement = HTMLElement & {
  setZoomFactor?: (factor: number) => void;
  getWebContentsId?: () => number;
};

type Editing = { anchor: ReviewAnchor; original: string; value: string };

const MIN_WIDTH = 320;
const MAX_WIDTH = 1280;
const GUTTER = 48;

/** The width the mock-up lays out at, in CSS pixels, for a canvas this wide. */
export function mockupLayoutWidth(available: number): number {
  return Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, available - GUTTER)));
}

export function MockupCanvas(props: MockupCanvasProps) {
  const { url, partition, name, notes, zoom, jumpTo, onPageCount } = props;
  const picking = props.picking ?? true;
  const stage = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const webview = useRef<WebviewElement | null>(null);
  const [available, setAvailable] = useState(800);
  // The page's own size in CSS pixels, as the guest reports it.
  const [page, setPage] = useState<{ width: number; height: number } | null>(null);
  const [guestId, setGuestId] = useState<number | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [jumpSeq, setJumpSeq] = useState(0);
  const lastJump = useRef<number | null>(null);
  const latest = useRef(props);
  latest.current = props;

  const layoutWidth = mockupLayoutWidth(available);
  const width = Math.round(layoutWidth * zoom);
  const height = Math.round((page?.height ?? Math.max(400, layoutWidth * 0.75)) * zoom);
  // Rects are fractions of the page's client width: a scrollbar in the guest must not shift pins.
  const marksWidth = page ? Math.min(width, Math.round(page.width * zoom)) : width;

  useEffect(() => {
    onPageCount(1);
  }, [onPageCount]);

  useEffect(() => {
    const element = scroll.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setAvailable(element.clientWidth));
    observer.observe(element);
    setAvailable(element.clientWidth || 800);
    return () => observer.disconnect();
  }, []);

  // A new document is a new guest: drop what the last one reported.
  useEffect(() => {
    setPage(null);
    setEditing(null);
  }, [url]);

  useEffect(() => {
    const element = webview.current;
    if (!element) return;
    const ready = () => {
      try {
        element.setZoomFactor?.(latest.current.zoom);
        setGuestId(element.getWebContentsId?.() ?? null);
      } catch {
        // Detached while loading; the next dom-ready arms it.
      }
    };
    element.addEventListener("dom-ready", ready);
    return () => element.removeEventListener("dom-ready", ready);
  }, [url]);

  useEffect(() => {
    try {
      webview.current?.setZoomFactor?.(zoom);
    } catch {
      // Not attached yet; dom-ready applies it.
    }
  }, [zoom]);

  // Both review tools pick: Note anchors a note, Edit text opens the run under the pointer.
  useEffect(() => {
    const bridge = window.lensElectron;
    if (guestId === null || !bridge?.onMockupReport) return;
    return bridge.onMockupReport((report) => {
      if (report.webContentsId !== guestId) return;
      if (report.type === "size") {
        setPage({ width: report.width, height: report.height });
        return;
      }
      const now = latest.current;
      if (now.picking === false) return;
      const anchor: ReviewAnchor = { page: 1, ...report.rect, key: report.key, quote: report.quote || undefined };
      if (now.tool === "edit") {
        const original = now.texts[report.key];
        if (!now.canEditText || original === undefined) return;
        const pending = now.pendingEdits.find((edit) => edit.key === report.key);
        setEditing({ anchor, original, value: pending?.after ?? original });
        return;
      }
      now.onAnchor(anchor);
    });
  }, [guestId]);

  useEffect(() => {
    const bridge = window.lensElectron;
    if (guestId === null || !bridge?.mockupPick) return;
    void bridge.mockupPick({ webContentsId: guestId, picking }).catch(() => undefined);
  }, [guestId, picking]);

  const prevTool = useRef(props.tool);
  useEffect(() => {
    if (prevTool.current !== props.tool && props.tool === "edit") {
      props.onRequirePicking?.();
    }
    prevTool.current = props.tool;
  }, [props.tool, props.onRequirePicking]);

  useEffect(() => {
    if (!picking) setEditing(null);
  }, [picking]);

  useEffect(() => {
    if (!jumpTo) {
      lastJump.current = null;
      return;
    }
    if (lastJump.current === jumpTo.serial) return;
    const note = notes.find((n) => n.id === jumpTo.id);
    if (!note) return;
    lastJump.current = jumpTo.serial;
    scroll.current?.scrollTo?.({ top: Math.max(0, note.anchor.y * height - 80), behavior: "smooth" });
    setJumpSeq((n) => n + 1);
  }, [jumpTo, notes, height]);

  const activeNote = props.activeNoteId ? notes.find((n) => n.id === props.activeNoteId) : undefined;
  const draft = props.draftAnchor;
  const cardAnchor = draft ?? activeNote?.anchor ?? null;
  const nextNumber = Math.max(0, ...notes.map((note) => note.number)) + 1;

  return (
    <div className="mockups-stage" ref={stage}>
      <div className="mockups-canvas" ref={scroll} data-tool={picking ? props.tool : "look"}>
        <div className="mockups-artboard" data-review-page="1" style={{ width, height }}>
          <webview
            allowpopups={false}
            aria-label={name}
            className="mockups-webview"
            data-testid="mockups-webview"
            partition={partition}
            ref={(element: WebviewElement | null) => {
              webview.current = element;
            }}
            src={url}
          />
          <div className="mockups-marks" style={{ width: marksWidth }}>
            {notes.map((note) => (
              <div
                key={note.id}
                className="review-page-mark-group"
                data-selected={note.id === props.activeNoteId}
                data-resolved={note.resolved}
                data-outdated={note.outdated}
                data-working={note.state === "working"}
                data-ready={note.state === "ready"}
              >
                <div className="review-page-mark" style={anchorStyle(note.anchor)} />
                <button
                  type="button"
                  data-review-pin={note.id}
                  className="review-page-pin"
                  aria-label={`Note ${note.number}`}
                  title={`Note ${note.number}`}
                  onClick={() => props.onOpenNote(note.id)}
                  style={{ left: note.anchor.x * 100 + "%", top: note.anchor.y * 100 + "%" }}
                >
                  {note.state === "ready" ? "✓" : note.number}
                </button>
              </div>
            ))}
            {draft && (
              <>
                <div className="review-page-mark preview" data-draft="true" style={anchorStyle(draft)} />
                <span
                  className="review-page-pin review-pin-draft"
                  aria-hidden="true"
                  style={{ left: draft.x * 100 + "%", top: draft.y * 100 + "%" }}
                >
                  {nextNumber}
                </span>
              </>
            )}
          </div>
          {editing && picking && props.tool === "edit" && (
            <TextRunEditor
              key={editing.anchor.key}
              anchor={editing.anchor}
              original={editing.original}
              value={editing.value}
              version={props.version}
              onCommit={props.onTextEdit}
              onClose={() => setEditing(null)}
            />
          )}
        </div>
      </div>
      {props.overlay}
      {props.card && cardAnchor && (
        <ReviewFloatingCardSlot
          stageRef={stage}
          scrollRef={scroll}
          positionKey={props.path}
          activeCardKey={draft ? `draft:${draft.x}:${draft.y}` : (activeNote?.id ?? "")}
          count={1}
          displayWidth={width}
          zoom={zoom}
          minimized={Boolean(props.cardMinimized)}
          detached={false}
          targetPage={1}
          anchor={cardAnchor}
          sheetDimensions={{ width: layoutWidth, height: page?.height ?? layoutWidth * 0.75 }}
          jumpSeq={jumpSeq}
          card={props.card}
        />
      )}
    </div>
  );
}
