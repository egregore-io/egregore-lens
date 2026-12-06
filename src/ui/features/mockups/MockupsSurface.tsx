import { useCallback, useEffect, useMemo, useState } from "react";
import { LayoutGrid, ShieldCheck } from "lucide-react";
import { useLensRuntimeOptional } from "@/runtime";
import type { PersistedActionItem } from "@/runtime/types/projects";
import { useSessionSliceStore } from "@/stores/session/store/sessionStore";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { consumeMockupOpenRequest, useMockupOpenRequest } from "@/stores/workbench/mockups";
import { activeProjectIdForRail } from "@/ui/features/projects/rail/projectRailScope";
import { useSurfaceHeader, type SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { MockupApproveControl } from "./MockupApproveControl";
import { MockupNameMenu } from "./MockupNameMenu";
import { MockupReviewHost } from "./MockupReviewHost";
import { MockupsListView } from "./MockupsListView";
import {
  buildMockupApprovalUpdate,
  deriveMockupState,
  findTicketByIdOrRef,
  normalizeMockupPath,
  readMockupApproval,
  sameMockupFamily,
} from "./mockupApproval";
import { useProjectMockups, type MockupCatalogEntry } from "./mockupDiscovery";
import {
  mockupFolder,
  mockupHeaderDeclaration,
  mockupListHeaderDeclaration,
  mockupName,
  type MockupDocument,
  type MockupHeaderState,
} from "./mockupHeader";
import "./mockups.css";

// T-332 (C47): the Mock-ups pane. Lens serves the mock-up itself (electron/mockupHost.cjs) and the
// pane shows it as an artboard on a canvas, reviewed with the file review's layer (MockupReviewHost).
// The address the webview loads is internal: the pane names a mock-up by its file and ticket only.

export { mockupFolder, mockupName, type MockupDocument };

function useActiveMockupProjectId(): string | null {
  const layoutPort = useLayoutPortOptional();
  const currentSessionId = useSessionSliceStore((state) => state.currentSessionId);
  const mainId = layoutPort?.state.regions.main.activeSurfaceId ?? null;
  const rightId = layoutPort?.state.regions.right?.activeSurfaceId ?? null;
  const mainSurface = mainId ? layoutPort?.state.surfaces[mainId] ?? null : null;
  const rightSurface = rightId ? layoutPort?.state.surfaces[rightId] ?? null : null;
  const mainSessionId = mainSurface?.kind === "chat" ? mainSurface.sessionId ?? currentSessionId : null;
  const rightSessionId = rightSurface?.kind === "chat" ? rightSurface.sessionId ?? currentSessionId : null;
  const mainMeta = useSessionSliceStore((state) => (mainSessionId ? state.sessions[mainSessionId]?.meta ?? null : null));
  const rightMeta = useSessionSliceStore((state) => (rightSessionId ? state.sessions[rightSessionId]?.meta ?? null : null));

  return useMemo(() => {
    if (!layoutPort) return null;
    const sessions = [mainMeta, rightMeta].filter((meta): meta is NonNullable<typeof meta> => Boolean(meta));
    return (
      activeProjectIdForRail({ currentSessionId, sessions, surface: mainSurface }) ??
      activeProjectIdForRail({ currentSessionId, sessions, surface: rightSurface })
    );
  }, [layoutPort, currentSessionId, mainSurface, rightSurface, mainMeta, rightMeta]);
}

export function MockupsSurface({ contract, active }: Partial<PaneContributionRenderProps>) {
  const surfaceId = contract?.identity.surfaceId;
  const runtime = useLensRuntimeOptional();
  const activeProjectId = useActiveMockupProjectId();
  const projectMockups = useProjectMockups(activeProjectId);

  const [doc, setDoc] = useState<MockupDocument | null>(null);
  const [view, setView] = useState<"canvas" | "list">("canvas");
  const [headerState, setHeaderState] = useState<MockupHeaderState | null>(null);
  const [lookedUpTickets, setLookedUpTickets] = useState<Record<string, PersistedActionItem>>({});

  // Chat, tickets and Files open a mock-up here through the request store.
  const request = useMockupOpenRequest();
  useEffect(() => {
    if (!request) return;
    if (request.targetSurfaceId && request.targetSurfaceId !== surfaceId) return;
    if (!consumeMockupOpenRequest(request.nonce)) return;
    if (doc?.path !== request.path) setHeaderState(null);
    setDoc(request.ticketId ? { path: request.path, ticketId: request.ticketId } : { path: request.path });
    setView("canvas");
  });

  const lookupRef = runtime?.projects?.lookupRef;
  useEffect(() => {
    const ref = doc?.ticketId;
    if (!ref || !lookupRef) return;
    if (findTicketByIdOrRef(ref, projectMockups.tickets) || lookedUpTickets[ref]) return;
    let cancelled = false;
    void lookupRef(ref)
      .then((res) => {
        if (!cancelled && res.kind === "task" && res.task) {
          setLookedUpTickets((prev) => ({ ...prev, [ref]: res.task! }));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [doc?.ticketId, lookupRef, projectMockups.tickets, lookedUpTickets]);

  const catalogEntryForDoc = useMemo(() => {
    if (!doc) return null;
    const normDocPath = normalizeMockupPath(doc.path);
    return (
      projectMockups.catalog.find(
        (entry) =>
          normalizeMockupPath(entry.path) === normDocPath ||
          entry.siblingPaths.some((siblingPath) => normalizeMockupPath(siblingPath) === normDocPath) ||
          sameMockupFamily(entry.path, doc.path),
      ) ?? null
    );
  }, [doc, projectMockups.catalog]);

  const linkedTicket = useMemo(() => {
    if (!doc) return null;
    if (doc.ticketId) {
      return findTicketByIdOrRef(doc.ticketId, projectMockups.tickets) ?? lookedUpTickets[doc.ticketId] ?? null;
    }
    return catalogEntryForDoc?.ticket ?? null;
  }, [doc, projectMockups.tickets, lookedUpTickets, catalogEntryForDoc]);

  const currentVersionLabel = headerState?.versionLabel ?? (headerState ? `v${headerState.version}` : "v1");
  const approval = linkedTicket ? readMockupApproval(linkedTicket.metadata) : null;
  const reviewState = doc
    ? deriveMockupState({
        path: doc.path,
        versionLabel: currentVersionLabel,
        sourceHash: headerState?.sourceHash,
        approval,
      })
    : "in-review";

  const updateActionItem = runtime?.actionItems?.update;
  const { updateTicketLocal } = projectMockups;
  const handleApprove = useCallback(
    async (ticket: PersistedActionItem) => {
      if (!doc || !updateActionItem) {
        throw new Error("Ticket updates are unavailable in this window.");
      }
      const { patch, options } = buildMockupApprovalUpdate(ticket, {
        path: doc.path,
        name: mockupName(doc.path),
        versionLabel: currentVersionLabel,
        sourceHash: headerState?.sourceHash,
      });
      const updated = await updateActionItem(ticket.id, patch, options);
      updateTicketLocal(updated);
      if (doc.ticketId) {
        setLookedUpTickets((prev) => (prev[doc.ticketId!] ? { ...prev, [doc.ticketId!]: updated } : prev));
      } else {
        const refOrId = updated.ref ?? updated.id;
        setDoc((prev) => (prev && prev.path === doc.path ? { ...prev, ticketId: refOrId } : prev));
      }
    },
    [doc, updateActionItem, currentVersionLabel, headerState?.sourceHash, updateTicketLocal],
  );

  const openCatalogEntry = useCallback(
    (entry: MockupCatalogEntry) => {
      if (doc?.path !== entry.path) {
        setHeaderState(null);
      }
      const ticketId = entry.ticket?.ref ?? entry.ticket?.id;
      setDoc(ticketId ? { path: entry.path, ticketId } : { path: entry.path });
      setView("canvas");
    },
    [doc?.path],
  );

  const availableTickets = projectMockups.selectedProjectId ? projectMockups.projectTickets : projectMockups.tickets;
  const hasBrowsableProject = projectMockups.projects.length > 0 || projectMockups.catalog.length > 0;

  const header = useMemo<SurfaceHeaderDeclaration>(() => {
    if (view === "list") {
      return mockupListHeaderDeclaration({
        projectName: projectMockups.selectedProjectName,
        hasOpenDoc: Boolean(doc),
        onToggleList: () => {
          if (doc) setView("canvas");
        },
      });
    }
    if (doc) {
      const ticketLabel = linkedTicket
        ? `${linkedTicket.ref ?? linkedTicket.id} · ${linkedTicket.title}`
        : doc.ticketId;
      const approvalSummary =
        reviewState === "approved" && approval
          ? `Approved (${approval.version})`
          : reviewState === "superseded" && approval
            ? `Superseded (approved ${approval.version})`
            : undefined;
      return mockupHeaderDeclaration(doc, headerState, {
        listOpen: false,
        onToggleList: () => setView("list"),
        switcher: (
          <MockupNameMenu
            currentPath={doc.path}
            entries={projectMockups.catalog}
            onSelect={openCatalogEntry}
            onShowAll={() => setView("list")}
          />
        ),
        approval: headerState ? (
          <MockupApproveControl
            approval={approval}
            availableTickets={availableTickets}
            canRecord={Boolean(updateActionItem)}
            linkedTicket={linkedTicket}
            name={mockupName(doc.path)}
            onApprove={handleApprove}
            openNotes={headerState.openNotes}
            reviewState={reviewState}
            sourceHash={headerState.sourceHash}
            ticketIdHint={doc.ticketId}
            versionLabel={currentVersionLabel}
          />
        ) : undefined,
        ticketLabel,
        approvalSummary,
      });
    }
    if (hasBrowsableProject) {
      return {
        identity: {
          leading: (
            <button
              aria-label="All mock-ups"
              aria-pressed={false}
              className="lens-surface-frame-item-button mockups-list-toggle"
              onClick={() => setView("list")}
              title="All mock-ups"
              type="button"
            >
              <LayoutGrid aria-hidden="true" size={14} />
            </button>
          ),
          title: "Mock-ups",
        },
      };
    }
    return { identity: { title: "Mock-ups" } };
  }, [
    view,
    projectMockups.selectedProjectName,
    projectMockups.catalog,
    doc,
    headerState,
    linkedTicket,
    reviewState,
    approval,
    availableTickets,
    updateActionItem,
    handleApprove,
    currentVersionLabel,
    openCatalogEntry,
    hasBrowsableProject,
  ]);
  const hasFrameHeader = useSurfaceHeader(active === false ? null : header);

  return (
    <section aria-label="Mock-ups" className="mockups-surface" data-testid="mockups-surface">
      {view === "list" ? (
        <MockupsListView
          currentPath={doc?.path ?? null}
          entries={projectMockups.catalog}
          error={projectMockups.error}
          loading={projectMockups.loading}
          onOpenMockup={openCatalogEntry}
          onSelectProject={projectMockups.setSelectedProjectId}
          projects={projectMockups.projects}
          selectedProjectId={projectMockups.selectedProjectId}
        />
      ) : doc ? (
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
        <div className="mockups-empty">
          <p>Open a mock-up from a chat, a ticket or Files.</p>
          {hasBrowsableProject ? (
            <button className="mockups-empty-browse" onClick={() => setView("list")} type="button">
              Browse all mock-ups
            </button>
          ) : null}
        </div>
      )}
      {doc && view === "canvas" ? (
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
