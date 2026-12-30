import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { anchorStyle } from "@/ui/features/explorer/review/reviewGeometry";
import { isLayoutResizeActive, subscribeLayoutResizeActive } from "@/ui/workbench/routing/panelDragSignals";
import { ReviewFloatingCardSlot } from "@/ui/features/explorer/review/ReviewFloatingCardSlot";
import { TextRunEditor } from "@/ui/features/explorer/review/TextRunEditor";
import type { ReviewAnchor, ReviewCanvasRenderProps, ReviewNote } from "@/ui/features/explorer/review/reviewTypes";
import "@/ui/features/explorer/review/ReviewPages.css";
import { MobileMockupFrame, type MockupEditSpec } from "./MobileMockupFrame";
import type { ElementInfo } from "./elementEdit/elementEditModel";

// (C47 N1): the mock-up canvas for the review layer. The mock-up is shown live in a webview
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
  /** Optional floating controls rendered inside `.mockups-stage`. */
  overlay?: ReactNode;
  /**
   * A design run board (C47 R): the page lays out at the board's viewport (1360×850, 390×844),
   * is shown `displayWidth` wide and scrolls inside its frame, in the earlier implementation draws it.
   */
  board?: { width: number; height: number; displayWidth: number };
  /** a tap on this board's picture before it was live; pick at the same point once ready. */
  pickAt?: { x: number; y: number; serial: number } | null;
  onPickAtDone?: () => void;
  /** Reports the board guest's webContents id (design run previews and picking at a point). */
  onGuest?: (guestId: number | null) => void;
  /** Drawn above a board ('s label: letter, name, state marks). */
  boardLabel?: ReactNode;
  /** A design run edits a picked text run in the earlier implementation's Edit text sheet instead of the inline editor. */
  onEditPick?: (pick: { anchor: ReviewAnchor; original: string; current: string }) => void;
  /** the note a design run's dock links to: its mark is outlined and its pin lit. */
  linkedNoteId?: string | null;
  /** (phone): the linked mark pulses once. */
  linkPulse?: boolean;
  /** scroll the page so this note's element is centred, without opening its card. */
  reveal?: { id: string; serial: number } | null;
  /** Edit (an element) is on: hover and click select, and the page previews the change set. */
  edit?: MockupEditSpec | null;
  onInspect?: (info: ElementInfo | null, failed: string[]) => void;
  /** (phone): Lens's own small bar, placed above the selected element (page fractions). */
  editBar?: { rect: [number, number, number, number]; node: ReactNode } | null;
};

type WebviewElement = HTMLElement & {
  setZoomFactor?: (factor: number) => void;
  insertCSS?: (css: string) => Promise<string>;
  getWebContentsId?: () => number;
  sendInputEvent?: (event: { type: string; x: number; y: number; button?: string; clickCount?: number }) => void;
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
  const mobile = partition === "lens-mobile";
  const [viewport, setViewport] = useState({ top: 0, height: 0 });
  const stage = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const webview = useRef<WebviewElement | null>(null);
  const pickedAt = useRef<number | null>(null);
  const [available, setAvailable] = useState(800);
  // The page's own size in CSS pixels, as the guest reports it.
  const [page, setPage] = useState<{ width: number; height: number; top: number } | null>(null);
  const [guestId, setGuestId] = useState<number | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [jumpSeq, setJumpSeq] = useState(0);
  const lastJump = useRef("");
  const [geometry, setGeometry] = useState<{key:string; rect:number[] | null; hidden?: boolean}[]>([]);
  const reveal = props.reveal ?? null;
  const focus = notes.find(note => note.id === (reveal?.id ?? jumpTo?.id));
  const focusKey = focus?.anchor.key;
  // Only send element paths and their original quotes, never discussion text.
  const draftKey = props.draftAnchor?.key;
  const draftQuote = props.draftAnchor?.quote;
  const targetSpec = useMemo(() => {
    const unique = new Map<string, {key:string; quote?:string}>();
    if (draftKey) unique.set(draftKey, { key: draftKey, quote: draftQuote });
    for (const {anchor: {key, quote}} of focus ? [focus, ...notes] : notes) {
      if (key && !unique.has(key)) unique.set(key, {key, quote});
      if (unique.size === 512) break;
    }
    return JSON.stringify([...unique.values()]);
  }, [notes, focus, draftKey, draftQuote]);
  // Thread edits and scrolling recreate note objects; don't re-arm the guest
  // or interrupt its own scroll unless actual targets changed.
  const targets = useMemo<{key:string;quote?:string}[]>(() => JSON.parse(targetSpec), [targetSpec]);
  const measured = useMemo(() => new Map(geometry.map(({key, rect}) => [key, rect])), [geometry]);
  // Out of sight in the page (scrolled away, cut off, folded) is not missing: only its frame hides.
  const hidden = useMemo(() => new Set(geometry.filter(a => a.hidden).map(a => a.key)), [geometry]);
  const missing = useMemo(() => notes.filter(n => n.anchor.key && measured.get(n.anchor.key) === null && !hidden.has(n.anchor.key))
    .map(n => n.id), [notes, measured, hidden]);
  const draftMissing = Boolean(draftKey && measured.get(draftKey) === null && !hidden.has(draftKey));
  useEffect(() => { props.onMissingNotes?.(missing); }, [missing, props.onMissingNotes]);
  useEffect(() => { props.onDraftMissing?.(draftMissing); }, [draftMissing, props.onDraftMissing]);
  const positioned = notes.flatMap(note => {
    const rect = note.anchor.key ? measured.get(note.anchor.key) : undefined;
    if (rect === null) return [];
    if (!rect) return [note];
    const [x, y, width, height] = rect;
    return [{...note, anchor: {...note.anchor, x, y, width, height}}];
  });
  const latest = useRef(props);
  latest.current = props;

  const board = props.board;
  const layoutWidth = board ? board.width : mockupLayoutWidth(available);
  // A board's own scale replaces the canvas zoom: sizes the board, the page keeps its viewport.
  const scale = board ? board.displayWidth / board.width : zoom;
  const width = board ? board.displayWidth : Math.round(layoutWidth * zoom);
  const height = board
    ? Math.round((board.displayWidth * board.height) / board.width)
    : Math.round((page?.height ?? Math.max(400, layoutWidth * 0.75)) * zoom);
  // Rects are fractions of the page's client width: a scrollbar in the guest must not shift pins.
  const marksWidth = page ? Math.min(width, Math.round(page.width * scale)) : width;

  useEffect(() => {
    onPageCount(1);
  }, [onPageCount]);

  useEffect(() => {
    const element = scroll.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    // The page inside is laid out anew for every width: once, when an edge that is dragged is let go.
    const observer = new ResizeObserver(() => { if (!isLayoutResizeActive()) setAvailable(element.clientWidth); });
    observer.observe(element);
    const rested = subscribeLayoutResizeActive((active) => { if (!active) setAvailable(element.clientWidth); });
    setAvailable(element.clientWidth || 800);
    return () => {
      observer.disconnect();
      rested();
    };
  }, []);

  // A new document is a new guest: drop what the last one reported.
  useEffect(() => {
    setPage(null);
    setGuestId(null);
    setGeometry([]);
    lastJump.current = "";
    setEditing(null);
  }, [url]);

  useEffect(() => {
    const element = webview.current;
    if (!element) return;
    const ready = () => {
      try {
        const now = latest.current;
        // Mock-up guests share one origin, so Chromium shares their zoom. A board keeps zoom 1 and is
        // scaled with CSS, in the earlier implementation scales its boards; the plain canvas keeps its own zoom.
        element.setZoomFactor?.(now.board ? 1 : now.zoom);
        // draws a board without scrollbars; the page's own bytes are untouched.
        if (now.board) void element.insertCSS?.("html{scrollbar-width:none}").catch(() => undefined);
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
      webview.current?.setZoomFactor?.(board ? 1 : scale);
    } catch {
      // Not attached yet; dom-ready applies it.
    }
  }, [scale, board]);
  useEffect(() => {
    latest.current.onGuest?.(guestId);
  }, [guestId]);

  // Both review tools pick, on the desktop guest and on the phone frame alike:
  // Note anchors a note, Edit text opens the run under the pointer.
  const pick = useRef((anchor: ReviewAnchor) => {
    const now = latest.current;
    const phone = now.partition === "lens-mobile";
    // In Look the phone page still starts a note on a press-and-hold, as before.
    if (now.picking === false && !phone) return;
    if (now.tool === "edit") {
      if (now.picking === false) return;
      const key = anchor.key ?? "";
      // A run board edits any leaf text the pick quotes; other mock-ups keep their captured runs.
      const original = now.texts[key] ?? (now.onEditPick && anchor.quote && anchor.quote.length < 280 ? anchor.quote : undefined);
      if (!now.canEditText || original === undefined) return;
      const pending = now.pendingEdits.find((edit) => edit.key === key);
      if (now.onEditPick) {
        now.onEditPick({ anchor, original, current: pending?.after ?? original });
        return;
      }
      // A plain mock-up's inline editor is placed over the desktop guest only.
      if (phone) return;
      setEditing({ anchor, original, value: pending?.after ?? original });
      return;
    }
    if (!phone || (now.tool === "note" && !now.draftAnchor)) now.onAnchor(anchor);
  });

  // The desktop guest reports its picks and geometry over the Electron bridge.
  useEffect(() => {
    const bridge = window.lensElectron;
    if (guestId === null || !bridge?.onMockupReport) return;
    return bridge.onMockupReport((report) => {
      if (report.webContentsId !== guestId) return;
      if (report.type === "anchors") {
        setGeometry(report.anchors);
        return;
      }
      if (report.type === "size") {
        setPage({ width: report.width, height: report.height, top: report.top ?? 0 });
        return;
      }
      if (report.type === "inspect") {
        if (latest.current.edit) latest.current.onInspect?.(report.info as ElementInfo | null, report.failed ?? []);
        return;
      }
      pick.current({ page: 1, ...report.rect, key: report.key, quote: report.quote || undefined });
    });
  }, [guestId]);

  // A design run board shows its version's saved text edits in the page (C47 R, 5.3).
  const boardTexts = useMemo(
    () => (props.board ? Object.entries(props.texts).map(([key, text]) => ({ key, text })) : []),
    [props.board, props.texts],
  );
  const textsSpec = JSON.stringify(boardTexts);
  const editSpec = props.edit ? JSON.stringify(props.edit) : "";
  // pass resolved Lens accent, contrast, and UI scale to the picker overlay only
  // (never to document art), and re-arm when Appearance or theme styles change.
  const [pickerThemeSpec, setPickerThemeSpec] = useState(() => readPickerThemeSpec());
  useEffect(() => {
    const sync = () => setPickerThemeSpec(readPickerThemeSpec());
    sync();
    window.addEventListener("lens:appearance-changed", sync);
    const THEME_STYLE_IDS = new Set(["lens-appearance-css", "lens-theme-css", "lens-user-css"]);
    const touchesThemeStyle = (records: MutationRecord[]) =>
      records.some((record) => {
        if (record.target instanceof Element && THEME_STYLE_IDS.has(record.target.id)) return true;
        if (record.target.parentElement && THEME_STYLE_IDS.has(record.target.parentElement.id)) return true;
        for (const node of [...record.addedNodes, ...record.removedNodes]) {
          if (node instanceof Element && THEME_STYLE_IDS.has(node.id)) return true;
        }
        return false;
      });
    let rootObserver: MutationObserver | null = null;
    let headObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      rootObserver = new MutationObserver(sync);
      rootObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["style", "data-theme", "class"],
      });
      if (document.head) {
        headObserver = new MutationObserver((records) => {
          if (touchesThemeStyle(records)) sync();
        });
        headObserver.observe(document.head, {
          childList: true,
          subtree: true,
          characterData: true,
        });
      }
    }
    return () => {
      window.removeEventListener("lens:appearance-changed", sync);
      rootObserver?.disconnect();
      headObserver?.disconnect();
    };
  }, []);
  useEffect(() => {
    const bridge = window.lensElectron;
    if (guestId === null || !bridge?.mockupPick) return;
    const texts = JSON.parse(textsSpec) as { key: string; text: string }[];
    const edit = editSpec ? (JSON.parse(editSpec) as MockupEditSpec) : null;
    const theme = pickerThemeSpec
      ? (JSON.parse(pickerThemeSpec) as { accent: string; onAccent: string; scale: number })
      : null;
    void bridge.mockupPick({
      webContentsId: guestId,
      picking,
      targets,
      focusKey,
      ...(texts.length ? { texts } : {}),
      ...(edit ? { edit } : {}),
      ...(theme ? { theme } : {}),
    })
      .then(() => {
        // The picker is armed: replay the tap that made this board live, at the same point.
        const at = latest.current.pickAt;
        const element = webview.current;
        if (!picking || !at || !element?.sendInputEvent || pickedAt.current === at.serial) return;
        pickedAt.current = at.serial;
        const size = latest.current.board ?? { width: element.clientWidth, height: element.clientHeight };
        const x = Math.round(at.x * size.width);
        const y = Math.round(at.y * size.height);
        element.sendInputEvent({ type: "mouseMove", x, y });
        element.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
        element.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
        latest.current.onPickAtDone?.();
      })
      .catch(() => undefined);
  }, [guestId, picking, targets, focusKey, jumpTo?.serial, reveal?.serial, textsSpec, props.pickAt?.serial, editSpec, pickerThemeSpec]);

  const textEditActive = Boolean(editing && picking && props.tool === "edit");
  useEffect(() => {
    latest.current.onTextEditActive?.(textEditActive);
  }, [textEditActive]);
  useEffect(
    () => () => {
      latest.current.onTextEditActive?.(false);
    },
    [],
  );

  useEffect(() => {
    if (!picking) setEditing(null);
  }, [picking]);

  const selected = positioned.find(n => n.id === jumpTo?.id);
  useEffect(() => {
    if (!jumpTo) {
      lastJump.current = "";
      return;
    }
    const el = scroll.current;
    if (!selected || !el || mobile || board || (focusKey && !measured.has(focusKey))) return;
    // Re-centre after dock reflow, not on unrelated thread updates.
    const {x, y, width: w, height: h} = selected.anchor;
    const signature = [jumpTo.serial, width, height, x, y, w, h].join(":");
    if (lastJump.current === signature) return;
    lastJump.current = signature;
    const artboard = el.querySelector<HTMLElement>(".mockups-artboard");
    el.scrollTo?.({
      top: Math.max(0, (artboard?.offsetTop ?? 0) + y * height + Math.min(h * height, el.clientHeight * .8) / 2 - el.clientHeight / 2),
      left: Math.max(0, (artboard?.offsetLeft ?? 0) + x * marksWidth + Math.min(w * marksWidth, el.clientWidth * .8) / 2 - el.clientWidth / 2),
      behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
    setJumpSeq(n => n + 1);
  }, [jumpTo, selected, measured, focusKey, mobile, width, height, marksWidth]);

  // The open comment stays where it was while its element is out of sight.
  const lastSeen = useRef<ReviewNote | null>(null);
  const inSight = positioned.find(n => n.id === props.activeNoteId);
  if (inSight) lastSeen.current = inSight;
  const waiting = notes.find(n => n.id === props.activeNoteId && n.anchor.key && hidden.has(n.anchor.key));
  const activeNote = inSight ?? (waiting && (lastSeen.current?.id === waiting.id ? lastSeen.current : waiting));
  const draft = props.draftAnchor;
  const anchor = draft ?? activeNote?.anchor ?? null;
  const visibleHeight = scroll.current?.clientHeight || 0;
  // A board scrolls inside its frame: page fractions move with the guest's scroll top.
  const inBoard = (a: ReviewAnchor): ReviewAnchor => board && page
    ? { ...a, y: (a.y * page.height - page.top) / board.height, height: (a.height * page.height) / board.height }
    : a;
  // On the phone the guest reports its scroll in its own CSS pixels; a board's frame is the board's
  // own height (scaled with CSS), a plain mock-up's is the visible canvas.
  const frameHeight = board ? board.height : visibleHeight;
  const cardAnchor = mobile && anchor && viewport.height && frameHeight
    ? { ...anchor, y: (anchor.y * viewport.height - viewport.top) / frameHeight,
        height: anchor.height * viewport.height / frameHeight }
    : anchor && inBoard(anchor);
  const nextNumber = Math.max(0, ...notes.map((note) => note.number)) + 1;
  // A design run board clips its page, pins and editor to 's frame; plain mock-ups keep their DOM.
  const wrapBoard = (children: ReactNode) => board ? <div className="mockups-board-clip">{children}</div> : children;
  // A board on the phone lays its page out at the board's own size and is scaled with CSS, as the
  // desktop guest is; a plain mock-up's frame fills the canvas.
  const mobileBoard = (frame: ReactNode) => board
    ? <div className="mockups-mobile-board" style={{ width: board.width, height: board.height, transform: `scale(${scale})`, transformOrigin: "0 0" }}>{frame}</div>
    : frame;

  return (
    <div className="mockups-stage" ref={stage}>
      <div className="mockups-canvas" ref={scroll} data-tool={picking ? props.tool : "look"}>
        <div className="mockups-artboard" data-review-page="1" data-board={board ? "" : undefined}
          style={{ width, height }}>
          {board ? props.boardLabel : null}
          {wrapBoard(<>
          {mobile ? mobileBoard(<MobileMockupFrame key={url} url={url} name={name} texts={boardTexts}
            pickAt={picking ? props.pickAt : null} onPickAtDone={props.onPickAtDone} onViewport={setViewport}
            targets={targets} focusKey={focusKey} focusSerial={reveal?.serial ?? jumpTo?.serial} onAnchors={setGeometry}
            picking={picking && (props.tool === "note" || props.tool === "edit")}
            edit={props.edit ?? null} onInspect={(info, failed) => latest.current.onInspect?.(info, failed)}
            onPick={value => pick.current(value)} />) : <webview
            allowpopups={false}
            aria-label={name}
            className="mockups-webview"
            data-testid="mockups-webview"
            partition={partition}
            ref={(element: WebviewElement | null) => {
              webview.current = element;
            }}
            src={url}
            style={board ? { width: board.width, height: board.height, transform: `scale(${scale})`, transformOrigin: "0 0" } : undefined}
          />}
          <div className="mockups-marks" style={mobile
            ? board
              ? { width: "100%", top: -viewport.top * scale, height: viewport.height ? viewport.height * scale : "100%" }
              : { width: "100%", top: -viewport.top, height: viewport.height || "100%" }
            : board && page
              ? { width: marksWidth, top: -page.top * scale, height: page.height * scale }
              : { width: marksWidth }}>
            {positioned.map((note) => (
              <div
                key={note.id}
                className="review-page-mark-group"
                data-selected={note.id === props.activeNoteId}
                data-orient={note.id === jumpTo?.id}
                data-resolved={note.resolved}
                data-outdated={note.outdated}
                data-working={note.state === "working"}
                data-ready={note.state === "ready"}
                data-state={note.resolved ? undefined : note.state}
                data-linked={props.linkedNoteId === note.id ? (props.linkPulse ? "pulse" : "true") : undefined}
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
            {props.editBar ? (
              <div className="ee-onboard" style={{ left: `${props.editBar.rect[0] * 100}%`, top: `${props.editBar.rect[1] * 100}%`,
                width: `${props.editBar.rect[2] * 100}%`, height: `${props.editBar.rect[3] * 100}%` }}>
                {props.editBar.node}
              </div>
            ) : null}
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
              anchor={inBoard(editing.anchor)}
              original={editing.original}
              value={editing.value}
              version={props.version}
              onCommit={props.onTextEdit}
              onClose={() => setEditing(null)}
            />
          )}
          </>)}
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
          zoom={scale}
          minimized={Boolean(props.cardMinimized)}
          detached={false}
          targetPage={1}
          anchor={cardAnchor}
          sheetDimensions={board
            ? { width: board.width, height: board.height }
            : { width: layoutWidth, height: page?.height ?? layoutWidth * 0.75 }}
          jumpSeq={jumpSeq}
          card={props.card}
        />
      )}
    </div>
  );
}

const DEFAULT_PICKER_UI_PX = 17;
const PLAIN_COLOR_RE = /^(?:#[0-9a-f]{3,8}|rgba?\(\s*[\d.\s,%\/]+\)|hsla?\(\s*[\d.\s,%\/deg]+\))$/i;

function resolvePickerCssColor(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (PLAIN_COLOR_RE.test(trimmed)) return trimmed;
  if (typeof document !== "undefined" && document.body) {
    const probe = document.createElement("span");
    probe.style.display = "none";
    probe.style.color = trimmed;
    document.body.appendChild(probe);
    const resolved = getComputedStyle(probe).color.trim();
    probe.remove();
    if (resolved && PLAIN_COLOR_RE.test(resolved)) return resolved;
  }
  return trimmed;
}

function readPickerThemeSpec(): string {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return "";
  const style = getComputedStyle(document.documentElement);
  const accent = style.getPropertyValue("--lens-accent").trim();
  const onAccent = style.getPropertyValue("--lens-text-on-accent").trim();
  const uiRaw = style.getPropertyValue("--lens-font-ui-size").trim();
  if (!accent && !onAccent && !uiRaw) return "";
  const uiPx = Number.parseFloat(uiRaw);
  const scale = Number.isFinite(uiPx) && uiPx > 0
    ? Math.round(Math.min(1.6, Math.max(0.75, uiPx / DEFAULT_PICKER_UI_PX)) * 1000) / 1000
    : 1;
  return JSON.stringify({
    accent: resolvePickerCssColor(accent, "#2563eb"),
    onAccent: resolvePickerCssColor(onAccent, "#ffffff"),
    scale,
  });
}
