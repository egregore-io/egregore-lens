import { useEffect, useMemo, useState } from "react";
import { ShieldCheck } from "lucide-react";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { useSurfaceHeader, type SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { consumeMockupOpenRequest, useMockupOpenRequest } from "@/stores/workbench/mockups";
import { MockupReviewHost } from "./MockupReviewHost";
import "./mockups.css";

// T-332 (C47): the Mock-ups pane. Lens serves the mock-up itself (electron/mockupHost.cjs) and the
// pane shows it as an artboard on a canvas, reviewed with the file review's layer (MockupReviewHost).
// The address the webview loads is internal: the pane names a mock-up by its file and ticket only.

export type MockupDocument = Readonly<{ path: string; ticketId?: string }>;

export function mockupName(path: string): string {
  const file = path.split(/[\\/]/).pop() ?? path;
  return file.replace(/\.html?$/i, "");
}

export function mockupFolder(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 2]! : "";
}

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
  // Chat, tickets and Files open a mock-up here through the request store.
  const request = useMockupOpenRequest();
  useEffect(() => {
    if (!request) return;
    if (request.targetSurfaceId && request.targetSurfaceId !== surfaceId) return;
    if (!consumeMockupOpenRequest(request.nonce)) return;
    setDoc(request.ticketId ? { path: request.path, ticketId: request.ticketId } : { path: request.path });
  });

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
      {doc ? (
        <MockupReviewHost name={mockupName(doc.path)} path={doc.path} />
      ) : (
        <p className="mockups-empty">Open a mock-up from a chat, a ticket or Files.</p>
      )}
      {doc ? (
        <div className="mockups-dock">
          <span className="mockups-island mockups-sandboxed" title="Served by Lens: sandboxed, no scripts, no network">
            <ShieldCheck aria-hidden size={13} />
            Sandboxed
          </span>
        </div>
      ) : null}
    </section>
  );
}
