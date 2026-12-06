import { useEffect, useMemo, useState } from "react";
import { ShieldCheck } from "lucide-react";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { useSurfaceHeader, type SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { consumeMockupOpenRequest, useMockupOpenRequest } from "@/stores/workbench/mockups";
import { MockupReviewHost } from "./MockupReviewHost";
import {
  mockupFolder,
  mockupHeaderDeclaration,
  mockupName,
  type MockupDocument,
  type MockupHeaderState,
} from "./mockupHeader";
import "./mockups.css";

// T-332 (C47): the Mock-ups pane. Lens serves the mock-up itself (electron/mockupHost.cjs) and the
// pane shows it as an artboard on a canvas, reviewed with the file review's layer (MockupReviewHost).
// The address the webview loads is internal: the pane names a mock-up by its file and ticket only.

export { mockupFolder, mockupName, type MockupDocument };

export function MockupsSurface({ contract, active }: Partial<PaneContributionRenderProps>) {
  const surfaceId = contract?.identity.surfaceId;
  const [doc, setDoc] = useState<MockupDocument | null>(null);
  const [headerState, setHeaderState] = useState<MockupHeaderState | null>(null);
  // Chat, tickets and Files open a mock-up here through the request store.
  const request = useMockupOpenRequest();
  useEffect(() => {
    if (!request) return;
    if (request.targetSurfaceId && request.targetSurfaceId !== surfaceId) return;
    if (!consumeMockupOpenRequest(request.nonce)) return;
    if (doc?.path !== request.path) setHeaderState(null);
    setDoc(request.ticketId ? { path: request.path, ticketId: request.ticketId } : { path: request.path });
  });

  const header = useMemo<SurfaceHeaderDeclaration>(
    () => (doc ? mockupHeaderDeclaration(doc, headerState) : { identity: { title: "Mock-ups" } }),
    [doc, headerState],
  );
  const hasFrameHeader = useSurfaceHeader(active === false ? null : header);

  return (
    <section aria-label="Mock-ups" className="mockups-surface" data-testid="mockups-surface">
      {doc ? (
        <MockupReviewHost
          inSurfaceFrame={hasFrameHeader}
          name={mockupName(doc.path)}
          onHeaderChange={setHeaderState}
          onSelectPath={(nextPath) => {
            if (nextPath !== doc.path) {
              setHeaderState(null);
              setDoc(doc.ticketId ? { path: nextPath, ticketId: doc.ticketId } : { path: nextPath });
            }
          }}
          path={doc.path}
        />
      ) : (
        <p className="mockups-empty">Open a mock-up from a chat, a ticket or Files.</p>
      )}
      {doc ? (
        <div className="mockups-dock">
          {hasFrameHeader && headerState ? (
            <div aria-label="Zoom" className="mockups-island mockups-zoom-island" role="group">
              <button
                aria-label="Zoom out"
                className="mockups-tool-button mockups-zoom-step"
                disabled={headerState.zoom <= 0.6}
                onClick={headerState.onZoomOut}
                title="Zoom out"
                type="button"
              >
                −
              </button>
              <button
                aria-pressed={!headerState.fitZoom && headerState.zoom === 1}
                className="mockups-tool-button mockups-zoom-value"
                onClick={headerState.onZoomReset}
                title="Reset to 100%"
                type="button"
              >
                {Math.round(headerState.zoom * 100)}%
              </button>
              <button
                aria-label="Zoom in"
                className="mockups-tool-button mockups-zoom-step"
                disabled={headerState.zoom >= 1.6}
                onClick={headerState.onZoomIn}
                title="Zoom in"
                type="button"
              >
                +
              </button>
              <button
                aria-pressed={headerState.fitZoom}
                className="mockups-tool-button"
                onClick={headerState.onZoomFit}
                title="Fit artboard to pane"
                type="button"
              >
                Fit
              </button>
            </div>
          ) : null}
          <span className="mockups-island mockups-sandboxed" title="Served by Lens: sandboxed, no network, no access to Lens">
            <ShieldCheck aria-hidden size={13} />
            Sandboxed
          </span>
        </div>
      ) : null}
    </section>
  );
}
