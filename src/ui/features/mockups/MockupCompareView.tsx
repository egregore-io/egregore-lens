import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { MobileMockupFrame } from "./MobileMockupFrame";

export type ComparePane = Readonly<{
  label: string;
  caption?: string;
  url: string | null;
  partition: string | null;
  status: "loading" | "ready" | "error";
  errorMessage?: string;
  options?: readonly { id: string; label: string }[];
  selectedId?: string;
  onSelectId?: (id: string) => void;
}>;

export type MockupCompareViewProps = Readonly<{
  left: ComparePane;
  right: ComparePane;
  zoom: number;
  changedCount?: number;
  onExit: () => void;
}>;

type WebviewElement = HTMLElement & {
  setZoomFactor?: (factor: number) => void;
  getWebContentsId?: () => number;
};

const DEFAULT_PANE_WIDTH = 480;
const MIN_PANE_WIDTH = 280;
const MAX_PANE_WIDTH = 960;
const DEFAULT_PANE_HEIGHT = 480;

function ComparePaneColumn({
  pane,
  side,
  zoom,
  changedCount,
}: {
  pane: ComparePane;
  side: "left" | "right";
  zoom: number;
  changedCount?: number;
}) {
  const columnRef = useRef<HTMLDivElement>(null);
  const webviewRef = useRef<WebviewElement | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const [paneWidth, setPaneWidth] = useState(DEFAULT_PANE_WIDTH);
  const [reportedHeight, setReportedHeight] = useState<number | null>(null);
  const [guestId, setGuestId] = useState<number | null>(null);

  useEffect(() => {
    const element = columnRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const measured = element.clientWidth;
      if (measured > 0) {
        setPaneWidth(Math.round(Math.min(MAX_PANE_WIDTH, Math.max(MIN_PANE_WIDTH, measured))));
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    setReportedHeight(null);
    setGuestId(null);
  }, [pane.url]);

  useEffect(() => {
    const element = webviewRef.current;
    if (!element || pane.status !== "ready" || !pane.url || !pane.partition) return;
    const ready = () => {
      try {
        element.setZoomFactor?.(zoomRef.current);
        setGuestId(element.getWebContentsId?.() ?? null);
      } catch {
        // Detached while loading; the next dom-ready arms it.
      }
    };
    element.addEventListener("dom-ready", ready);
    return () => element.removeEventListener("dom-ready", ready);
  }, [pane.status, pane.url, pane.partition]);

  useEffect(() => {
    try {
      webviewRef.current?.setZoomFactor?.(zoom);
    } catch {
      // Not attached yet; dom-ready applies it.
    }
  }, [zoom, pane.url]);

  useEffect(() => {
    const bridge = window.lensElectron;
    if (guestId === null) return;
    const stop = bridge?.onMockupReport?.((report) => {
      if (report.webContentsId !== guestId) return;
      if (report.type === "size") {
        setReportedHeight(report.height);
      }
    });
    void bridge?.mockupPick?.({ webContentsId: guestId, picking: false }).catch(() => undefined);
    return stop;
  }, [guestId]);

  const width = Math.round(paneWidth * zoom);
  const height = Math.round((reportedHeight ?? DEFAULT_PANE_HEIGHT) * zoom);
  const selectAriaLabel = side === "left" ? "Compare left version" : "Compare right version";
  const showSelect = Boolean(pane.options && pane.options.length > 2);
  const showChanged = side === "right" && typeof changedCount === "number" && changedCount > 0;

  return (
    <div className="mockups-compare-pane" ref={columnRef}>
      <div className="mockups-compare-head">
        {showSelect ? (
          <select
            aria-label={selectAriaLabel}
            className="mockups-compare-select"
            onChange={(event) => pane.onSelectId?.(event.target.value)}
            value={pane.selectedId ?? ""}
          >
            {pane.options!.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        ) : (
          <span className="mockups-compare-label">{pane.label}</span>
        )}
        {pane.caption ? <span className="mockups-compare-caption">{pane.caption}</span> : null}
        {showChanged ? (
          <span className="mockups-compare-changes">
            {changedCount} change{changedCount === 1 ? "" : "s"}
          </span>
        ) : null}
      </div>
      {pane.status === "ready" && pane.url && pane.partition ? (
        <div className="mockups-compare-stage">
          <div className="mockups-artboard" style={{ width, height }}>
            {pane.partition === "lens-mobile" ? <MobileMockupFrame key={pane.url} url={pane.url} name="Compare mock-up" /> : <webview
              allowpopups={false}
              aria-label={pane.label}
              className="mockups-webview"
              data-testid="mockups-compare-webview"
              partition={pane.partition}
              ref={(element: WebviewElement | null) => {
                webviewRef.current = element;
              }}
              src={pane.url}
            />}
          </div>
        </div>
      ) : (
        <p className="mockups-empty" role={pane.status === "error" ? "alert" : "status"}>
          {pane.status === "error" ? pane.errorMessage || "Could not load mock-up version." : "Opening mock-up…"}
        </p>
      )}
    </div>
  );
}

export function MockupCompareView({ left, right, zoom, changedCount, onExit }: MockupCompareViewProps) {
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.nativeEvent.isComposing ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey
    ) {
      return;
    }
    const target = event.target;
    if (
      target instanceof Element &&
      ((target instanceof HTMLElement && target.isContentEditable) ||
        Boolean(target.closest("input, textarea, select, [contenteditable=true], [contenteditable=plaintext-only]")))
    ) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onExit();
    }
  };

  return (
    <div
      aria-label="Compare versions"
      className="mockups-canvas mockups-compare-canvas"
      onKeyDown={handleKeyDown}
      tabIndex={-1}
    >
      <div className="mockups-compare-grid">
        <ComparePaneColumn pane={left} side="left" zoom={zoom} />
        <ComparePaneColumn changedCount={changedCount} pane={right} side="right" zoom={zoom} />
      </div>
    </div>
  );
}
