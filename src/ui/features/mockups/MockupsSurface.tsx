import { useEffect, useMemo, useRef, useState } from "react";
import { Minus, Plus, Scan, ShieldCheck } from "lucide-react";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { useSurfaceHeader, type SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { consumeMockupOpenRequest, useMockupOpenRequest } from "@/stores/workbench/mockups";
import "./mockups.css";

// T-332 (C47): the Mock-ups pane. Lens serves the mock-up itself (electron/mockupHost.cjs) and the
// pane shows it as an artboard on a canvas. The address the webview loads is internal: the pane
// names a mock-up by its file and ticket only.

export type MockupDocument = Readonly<{ path: string; ticketId?: string }>;

type Served =
  | { status: "loading" }
  | { status: "ready"; url: string; partition: string }
  | { status: "error"; message: string };

const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 2] as const;
export type MockupZoom = "fit" | (typeof ZOOM_STEPS)[number];

export function mockupName(path: string): string {
  const file = path.split(/[\\/]/).pop() ?? path;
  return file.replace(/\.html?$/i, "");
}

export function mockupFolder(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 2]! : "";
}

export function stepZoom(zoom: MockupZoom, direction: 1 | -1): MockupZoom {
  const current = zoom === "fit" ? 1 : zoom;
  const index = ZOOM_STEPS.indexOf(current as (typeof ZOOM_STEPS)[number]);
  const next = ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, index + direction))];
  return next ?? 1;
}

/** Ask Lens to serve the mock-up; release it when the pane shows something else or closes. */
function useServedMockup(path: string | null): Served | null {
  const [served, setServed] = useState<Served | null>(null);
  useEffect(() => {
    if (!path) {
      setServed(null);
      return;
    }
    const bridge = window.lensElectron;
    if (!bridge?.mockupOpen) {
      setServed({ status: "error", message: "Mock-ups open in the Lens desktop app." });
      return;
    }
    let live = true;
    let token: string | null = null;
    setServed({ status: "loading" });
    bridge.mockupOpen({ filePath: path }).then(
      (result) => {
        if (live) {
          token = result.token;
          setServed({ status: "ready", url: result.url, partition: result.partition });
        } else {
          void bridge.mockupClose?.(result.token);
        }
      },
      (error: unknown) => {
        if (live) setServed({ status: "error", message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => {
      live = false;
      if (token) void bridge.mockupClose?.(token);
    };
  }, [path]);
  return served;
}

type WebviewElement = HTMLElement & { setZoomFactor?: (factor: number) => void };

function MockupInfoCard({ doc }: { doc: MockupDocument }) {
  return (
    <div className="mockups-info">
      <dl>
        <dt>File</dt>
        <dd title={doc.path}>{doc.path}</dd>
        <dt>Ticket</dt>
        <dd>{doc.ticketId ?? "None"}</dd>
      </dl>
      <p className="mockups-info-served">
        <ShieldCheck aria-hidden size={13} />
        Served by Lens · sandboxed, no scripts, no network
      </p>
    </div>
  );
}

export function MockupsSurface({ contract, active }: Partial<PaneContributionRenderProps>) {
  const surfaceId = contract?.identity.surfaceId;
  const [doc, setDoc] = useState<MockupDocument | null>(null);
  const [zoom, setZoom] = useState<MockupZoom>("fit");
  const webview = useRef<WebviewElement | null>(null);

  // Chat, tickets and Files open a mock-up here through the request store.
  const request = useMockupOpenRequest();
  useEffect(() => {
    if (!request) return;
    if (request.targetSurfaceId && request.targetSurfaceId !== surfaceId) return;
    if (!consumeMockupOpenRequest(request.nonce)) return;
    setDoc(request.ticketId ? { path: request.path, ticketId: request.ticketId } : { path: request.path });
    setZoom("fit");
  });

  const served = useServedMockup(doc?.path ?? null);

  const factor = zoom === "fit" ? 1 : zoom;
  useEffect(() => {
    const element = webview.current;
    if (!element) return;
    const apply = () => element.setZoomFactor?.(factor);
    element.addEventListener("dom-ready", apply);
    return () => element.removeEventListener("dom-ready", apply);
  }, [served]);
  useEffect(() => {
    try {
      webview.current?.setZoomFactor?.(factor);
    } catch {
      // Not attached yet; dom-ready applies it.
    }
  }, [factor]);

  const header = useMemo<SurfaceHeaderDeclaration>(
    () =>
      doc
        ? { identity: { title: mockupName(doc.path), crumb: mockupFolder(doc.path), card: <MockupInfoCard doc={doc} /> } }
        : { identity: { title: "Mock-ups" } },
    [doc],
  );
  useSurfaceHeader(active === false ? null : header);

  return (
    <section aria-label="Mock-ups" className="mockups-surface" data-testid="mockups-surface">
      <div className="mockups-canvas">
        {!doc ? (
          <p className="mockups-empty">Open a mock-up from a chat, a ticket or Files.</p>
        ) : served?.status === "error" ? (
          <p className="mockups-empty" role="alert">
            {served.message}
          </p>
        ) : served?.status === "ready" ? (
          <div className="mockups-artboard" data-zoom={zoom}>
            <webview
              allowpopups={false}
              aria-label={mockupName(doc.path)}
              className="mockups-webview"
              data-testid="mockups-webview"
              partition={served.partition}
              ref={(element: WebviewElement | null) => {
                webview.current = element;
              }}
              src={served.url}
            />
          </div>
        ) : (
          <p className="mockups-empty" role="status">
            Opening mock-up…
          </p>
        )}
      </div>
      {doc ? (
        <div className="mockups-dock">
          <div className="mockups-island" role="group" aria-label="Zoom">
            <button aria-label="Zoom out" onClick={() => setZoom((z) => stepZoom(z, -1))} type="button">
              <Minus aria-hidden size={14} />
            </button>
            <span className="mockups-zoom">{zoom === "fit" ? "Fit" : `${Math.round(zoom * 100)}%`}</span>
            <button aria-label="Zoom in" onClick={() => setZoom((z) => stepZoom(z, 1))} type="button">
              <Plus aria-hidden size={14} />
            </button>
            <button aria-label="Fit" aria-pressed={zoom === "fit"} onClick={() => setZoom("fit")} type="button">
              <Scan aria-hidden size={14} />
            </button>
          </div>
          <span className="mockups-island mockups-sandboxed" title="Served by Lens: sandboxed, no scripts, no network">
            <ShieldCheck aria-hidden size={13} />
            Sandboxed
          </span>
        </div>
      ) : null}
    </section>
  );
}
