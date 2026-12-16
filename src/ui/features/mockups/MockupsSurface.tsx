import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ArrowLeft, LayoutGrid, MessagesSquare, ShieldCheck, X } from "lucide-react";
import { MockupPageMenu, useMockupPages } from "./MockupPageMenu";
import { usePhoneDrawerClose } from "@/ui/workbench/layout/PhoneDrawerContext";
import { lensRuntimeVisitFor, useLensRuntimeOptional } from "@/runtime";
import type { PersistedActionItem } from "@/runtime/types/projects";
import { useSessionStore } from "@/stores/session/store/sessionStore";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { consumeMockupOpenRequest, useMockupOpenRequest } from "@/stores/workbench/mockups";
import { activeProjectIdForRail } from "@/ui/features/projects/rail/projectRailScope";
import { TicketChip } from "@/ui/features/references/chips/kindChips";
import { useSurfaceHeader, type SurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { MockupApproveControl } from "./MockupApproveControl";
import { MockupNameMenu } from "./MockupNameMenu";
import { MockupReviewHost } from "./MockupReviewHost";
import { MockupsListView } from "./MockupsListView";
import {
  buildMockupApprovalLink,
  deriveMockupState,
  findTicketByIdOrRef,
  normalizeMockupPath,
  approvalForTicket,
  sameMockupFamily,
  ticketsAttachingMockup,
} from "./mockupApproval";
import { useProjectMockups, useTicketDocuments, type MockupCatalogEntry } from "./mockupDiscovery";
import { readBundledBoardIntegration, useBundledBoardIntegration } from "../projects/bundledBoard";
import {
  mockupFolder,
  mockupHeaderDeclaration,
  mockupListHeaderDeclaration,
  mockupName,
  type MockupDocument,
  type MockupHeaderState,
} from "./mockupHeader";
import {
  readMockupsSurfaceState,
  type MockupsCanvasMode,
  type MockupsReviewTool,
  type MockupsViewMode,
} from "./mockupsSurfaceState";
import "./mockups.css";

// T-332 (C47): the Mock-ups pane. Lens serves the mock-up itself (electron/mockupHost.cjs) and the
// pane shows it as an artboard on a canvas, reviewed with the file review's layer (MockupReviewHost).
// The address the webview loads is internal: the pane names a mock-up by its file and ticket only.

export { mockupFolder, mockupName, type MockupDocument };

function useActiveMockupProjectId(): string | null {
  const layoutPort = useLayoutPortOptional();
  const currentSessionId = useSessionStore((state) => state.currentSessionId);
  const mainId = layoutPort?.state.regions.main.activeSurfaceId ?? null;
  const rightId = layoutPort?.state.regions.right?.activeSurfaceId ?? null;
  const mainSurface = mainId ? layoutPort?.state.surfaces[mainId] ?? null : null;
  const rightSurface = rightId ? layoutPort?.state.surfaces[rightId] ?? null : null;
  const mainSessionId = mainSurface?.kind === "chat" ? mainSurface.sessionId ?? currentSessionId : null;
  const rightSessionId = rightSurface?.kind === "chat" ? rightSurface.sessionId ?? currentSessionId : null;
  const mainMeta = useSessionStore((state) => (mainSessionId ? state.sessions[mainSessionId]?.meta ?? null : null));
  const rightMeta = useSessionStore((state) => (rightSessionId ? state.sessions[rightSessionId]?.meta ?? null : null));

  return useMemo(() => {
    if (!layoutPort) return null;
    const sessions = [mainMeta, rightMeta].filter((meta): meta is NonNullable<typeof meta> => Boolean(meta));
    return (
      activeProjectIdForRail({ currentSessionId, sessions, surface: mainSurface }) ??
      activeProjectIdForRail({ currentSessionId, sessions, surface: rightSurface })
    );
  }, [layoutPort, currentSessionId, mainSurface, rightSurface, mainMeta, rightMeta]);
}

// Instance state is cloned on patch and decoded on every read. Compare the
// document fields so a delayed update cannot replace another page or owner.
function sameDocument(a: MockupDocument | null, b: MockupDocument | null): boolean {
  return a?.path === b?.path && a?.ticketId === b?.ticketId && a?.sourceAgent === b?.sourceAgent;
}

const noItemRead = () => null;
const subscribeNever = () => () => {};

export function MockupsSurface({ contract }: Partial<PaneContributionRenderProps>) {
  const closeDrawer = usePhoneDrawerClose();
  const surfaceId = contract?.identity.surfaceId;
  const runtime = useLensRuntimeOptional();
  const visit = lensRuntimeVisitFor(runtime);
  const board = useBundledBoardIntegration();
  const review = board?.ticketReview;
  const witnessPort = review?.authoritativeItems;
  const readWitness = useSyncExternalStore(
    witnessPort?.subscribe ?? subscribeNever,
    witnessPort?.getSnapshot ?? noItemRead,
    noItemRead,
  );
  const ticketSource = visit !== null ? board?.actionItems : undefined;
  const currentWitness = readWitness && readWitness.visit === visit && ticketSource?.readStatus?.()?.state === "current"
    ? readWitness : null;
  const activeProjectId = useActiveMockupProjectId();
  const projectMockups = useProjectMockups(activeProjectId, visit, currentWitness !== null, ticketSource);

  const instanceState = contract?.instanceState;
  const persistedState = readMockupsSurfaceState(instanceState);
  const [localDoc, setLocalDoc] = useState<MockupDocument | null>(() => persistedState.doc);
  const [localView, setLocalView] = useState<MockupsViewMode>(() => persistedState.view);
  const [localReviewState, setLocalReviewState] = useState<{
    notesOpen: boolean;
    canvasMode: MockupsCanvasMode;
    reviewTool: MockupsReviewTool;
  }>(() => ({
    notesOpen: persistedState.notesOpen,
    canvasMode: persistedState.canvasMode,
    reviewTool: persistedState.reviewTool,
  }));

  const doc = instanceState ? persistedState.doc : localDoc;
  const view = instanceState ? persistedState.view : localView;
  const persistedNotesOpen = instanceState ? persistedState.notesOpen : localReviewState.notesOpen;
  const persistedCanvasMode = instanceState ? persistedState.canvasMode : localReviewState.canvasMode;
  const persistedReviewTool = instanceState ? persistedState.reviewTool : localReviewState.reviewTool;

  const setDoc = useCallback(
    (next: MockupDocument | null | ((prev: MockupDocument | null) => MockupDocument | null)) => {
      if (instanceState) {
        const current = readMockupsSurfaceState(instanceState).doc;
        const resolved = typeof next === "function" ? next(current) : next;
        if (!sameDocument(current, resolved)) instanceState.patch({ doc: resolved });
      } else {
        setLocalDoc(next);
      }
    },
    [instanceState],
  );

  const setView = useCallback(
    (next: MockupsViewMode) => {
      if (instanceState) {
        instanceState.patch({ view: next });
      } else {
        setLocalView(next);
      }
    },
    [instanceState],
  );

  const handleReviewStateChange = useCallback(
    (next: { notesOpen: boolean; canvasMode: MockupsCanvasMode; reviewTool: MockupsReviewTool }) => {
      if (instanceState) {
        const current = readMockupsSurfaceState(instanceState);
        if (
          current.notesOpen === next.notesOpen &&
          current.canvasMode === next.canvasMode &&
          current.reviewTool === next.reviewTool
        ) {
          return;
        }
        instanceState.patch({
          notesOpen: next.notesOpen,
          canvasMode: next.canvasMode,
          reviewTool: next.reviewTool,
        });
      } else {
        setLocalReviewState(next);
      }
    },
    [instanceState],
  );
  const { pages, index, pending, failed, retry } = useMockupPages(doc?.path, visit);
  const loadingIndex = index && (pending || failed || pages.length === 1);
  const inMenu = pages.length > 1 && (index || view === "pages");
  const [headerState, setHeaderState] = useState<MockupHeaderState | null>(null);
  useEffect(() => {
    if (!index || pages.length !== 1) return;
    setDoc((current) => current && sameDocument(current, doc) ? { ...current, path: pages[0]! } : current);
  }, [doc, index, pages, setDoc]);
  const [lookedUp, setLookedUp] = useState<{ ref: string; visit: number; ticket: PersistedActionItem } | null>(null);

  // Chat, tickets and Files open a mock-up here through the request store.
  const request = useMockupOpenRequest();
  useEffect(() => {
    if (!request) return;
    if (request.targetSurfaceId && request.targetSurfaceId !== surfaceId) return;
    if (!consumeMockupOpenRequest(request.nonce)) return;
    if (request.path === null) {
      setView("list");
      return;
    }
    if (doc?.path !== request.path) setHeaderState(null);
    setDoc({
      path: request.path,
      ...(request.ticketId ? { ticketId: request.ticketId } : {}),
      ...(request.sourceAgent ? { sourceAgent: request.sourceAgent } : {}),
    });
    setView("canvas");
  });

  const lookupRef = runtime?.projects?.lookupRef;
  const ticketRef = doc?.ticketId;
  const sharedTicket = ticketRef ? findTicketByIdOrRef(ticketRef, projectMockups.tickets) : null;
  const lookedUpTicket = lookedUp && lookedUp.ref === ticketRef && lookedUp.visit === visit ? lookedUp.ticket : null;
  useEffect(() => {
    if (!ticketRef || !lookupRef || visit === null || sharedTicket) return;
    let cancelled = false;
    void lookupRef(ticketRef)
      .then((res) => {
        if (!cancelled && lensRuntimeVisitFor(runtime) === visit && res.kind === "task" && res.task) {
          setLookedUp({ ref: ticketRef, visit, ticket: res.task });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [ticketRef, lookupRef, runtime, visit, sharedTicket]);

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

  const availableTickets = useMemo(
    () => (projectMockups.selectedProjectId ? projectMockups.projectTickets : projectMockups.tickets)
      .filter((ticket) => Boolean(ticket.egregoreProjectId) && currentWitness?.items.includes(ticket)),
    [projectMockups.selectedProjectId, projectMockups.projectTickets, projectMockups.tickets, currentWitness],
  );

  // T-1185: a mock-up opened from a chat or Files still finds its ticket: the one ticket, of those
  // Approve would offer, with this file or another file of its <topic>-mockups folder attached.
  const findByAttachment = Boolean(doc) && !ticketRef && !catalogEntryForDoc?.ticket;
  const attachedDocuments = useTicketDocuments(availableTickets, visit, findByAttachment);
  const attachedTicket = useMemo(() => {
    if (!doc || !findByAttachment) return null;
    const matches = ticketsAttachingMockup(doc.path, attachedDocuments, availableTickets);
    return matches.length === 1 ? matches[0]! : null;
  }, [doc, findByAttachment, attachedDocuments, availableTickets]);

  const linkedTicket = !doc
    ? null
    : ticketRef
      ? sharedTicket ?? lookedUpTicket
      : catalogEntryForDoc?.ticket ?? attachedTicket;

  const currentVersionLabel = headerState?.versionLabel ?? (headerState ? `v${headerState.version}` : "v1");
  const approval = linkedTicket && doc ? approvalForTicket(linkedTicket, doc.path) : null;
  const reviewState = doc
    ? deriveMockupState({
        path: doc.path,
        versionLabel: currentVersionLabel,
        sourceHash: headerState?.sourceHash,
        approval,
      })
    : "in-review";

  const canRecord = Boolean(review && currentWitness &&
    (!linkedTicket || (linkedTicket.egregoreProjectId && currentWitness.items.includes(linkedTicket))));
  const handleApprove = useCallback(
    async (ticket: PersistedActionItem) => {
      if (!doc || !review || visit === null ||
          readBundledBoardIntegration() !== board || lensRuntimeVisitFor(runtime) !== visit) {
        throw new Error("The Action Board changed or is unavailable. Open the current mock-up and try again.");
      }
      const latestRead = witnessPort?.getSnapshot();
      if (!latestRead || latestRead.visit !== visit || ticketSource?.readStatus?.()?.state !== "current" ||
          !latestRead.items.includes(ticket) || !ticketSource.getSnapshot().includes(ticket)) {
        throw new Error("Wait for the current Action Board ticket before recording approval.");
      }
      const addLink = runtime?.actionItems?.addBoardLink;
      if (!addLink) throw new Error("This Board does not support versioned approvals.");
      const link = buildMockupApprovalLink(ticket, {
        path: doc.path,
        versionLabel: currentVersionLabel,
        sourceHash: headerState?.sourceHash,
      });
      await addLink(link);
      if (readBundledBoardIntegration() !== board || lensRuntimeVisitFor(runtime) !== visit) return;
      await ticketSource.refresh();
      if (readBundledBoardIntegration() !== board || lensRuntimeVisitFor(runtime) !== visit) return;
      // The saved row arrives via the shared Action Board source. Only attach
      // the ticket to this pane if it is still showing the approved document.
      if (!doc.ticketId) {
        setDoc((prev) => prev && sameDocument(prev, doc) ? { ...prev, ticketId: ticket.ref ?? ticket.id } : prev);
      }
    },
    [doc, board, review, runtime, visit, witnessPort, ticketSource, currentVersionLabel, headerState?.sourceHash, setDoc],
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
    if (doc && (inMenu || loadingIndex)) {
      return {
        identity: {
          title: mockupFolder(doc.path),
          leading: (
            <button type="button" className="lens-surface-frame-item-button mockups-list-toggle"
              aria-label="All mock-ups" title="All mock-ups" onClick={() => setView("list")}>
              <LayoutGrid aria-hidden size={14} />
            </button>
          ),
        },
      };
    }
    if (doc) {
      const ticketLabel = linkedTicket
        ? `${linkedTicket.ref ?? linkedTicket.id} · ${linkedTicket.title}`
        : doc.ticketId;
      const ticketChipRef = linkedTicket ? linkedTicket.ref : doc.ticketId;
      const approvalSummary =
        reviewState === "approved" && approval
          ? `Approved (${approval.version})`
          : reviewState === "superseded" && approval
            ? `Superseded (approved ${approval.version})`
            : undefined;
      const pageHeader = mockupHeaderDeclaration(doc, headerState, {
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
            key={JSON.stringify([visit, doc.path, doc.ticketId])}
            approval={approval}
            availableTickets={availableTickets}
            canRecord={canRecord}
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
        ...(ticketChipRef ? { ticket: <TicketChip alias={ticketChipRef} /> } : {}),
        ticketLabel,
        approvalSummary,
      });
      if (pages.length > 1 && pageHeader.identity) {
        return {
          ...pageHeader,
          identity: {
            ...pageHeader.identity,
            leading: (
              <button type="button" className="lens-surface-frame-item-button mockups-list-toggle"
                aria-label="Back to menu" title="Back to menu" onClick={() => setView("pages")}>
                <ArrowLeft aria-hidden size={16} />
              </button>
            ),
          },
        };
      }
      return pageHeader;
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
    inMenu,
    loadingIndex,
    pages.length,
    projectMockups.selectedProjectName,
    projectMockups.catalog,
    doc,
    headerState,
    linkedTicket,
    reviewState,
    approval,
    availableTickets,
    canRecord,
    visit,
    handleApprove,
    currentVersionLabel,
    openCatalogEntry,
    hasBrowsableProject,
  ]);
  const hasFrameHeader = useSurfaceHeader(header);

  return (
    <section aria-label="Mock-ups" className="mockups-surface" data-testid="mockups-surface">
      {closeDrawer && (
        <header data-phone-drawer-header="mockups">
          {doc && view !== "list" && header.identity?.leading}
          <strong>{view !== "list" && doc ? header.identity?.title : "Mock-ups"}</strong>
          {view === "canvas" && doc && !inMenu && !loadingIndex && headerState && (
            <button type="button" aria-label="Notes" aria-pressed={headerState.notesOpen}
              onClick={headerState.onToggleNotes}>
              <MessagesSquare aria-hidden size={18} />
            </button>
          )}
          {view === "canvas" && header.items?.find(item => item.id === "approve")?.content}
          <button type="button" aria-label="Close mock-ups drawer" onClick={closeDrawer}>
            <X aria-hidden="true" size={18} />
          </button>
        </header>
      )}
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
      ) : index && failed ? (
        <div className="mockups-empty">
          <p role="alert">Could not list mock-up pages.</p>
          <button className="mockups-empty-browse" onClick={retry} type="button">Try again</button>
        </div>
      ) : loadingIndex ? (
        <p role="status" className="mockups-empty">Opening mock-up…</p>
      ) : doc && inMenu ? (
        <MockupPageMenu pages={pages} onOpen={(path) => {
          setHeaderState(null);
          // A sibling may belong to another ticket. Never carry an individual
          // page's approval target or author across to a different document.
          const entry = projectMockups.catalog.find(item => item.path === path);
          if (!index && path !== doc.path) {
            if (entry) openCatalogEntry(entry);
            else setDoc({ path });
          } else setDoc({ ...doc, path });
          setView("canvas");
        }} />
      ) : doc ? (
        <MockupReviewHost
          inSurfaceFrame={hasFrameHeader || !!closeDrawer}
          initialCanvasMode={persistedCanvasMode}
          initialNotesOpen={persistedNotesOpen}
          initialReviewTool={persistedReviewTool}
          name={mockupName(doc.path)}
          onHeaderChange={setHeaderState}
          onReviewStateChange={handleReviewStateChange}
          onSelectPath={(nextPath) => {
            if (nextPath !== doc.path) {
              setHeaderState(null);
              setDoc({ ...doc, path: nextPath });
            }
          }}
          path={doc.path}
          sourceAgent={doc.sourceAgent ?? null}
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
      {!closeDrawer && doc && view === "canvas" && !loadingIndex && !inMenu ? (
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
