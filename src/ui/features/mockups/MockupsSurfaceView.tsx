import { PageComing } from "@/ui/design/patterns/layout";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ArrowLeft, Check, GitFork, History, LayoutGrid, ListTree, MessageSquare, MessagesSquare, PanelLeft, ShieldCheck, X } from "lucide-react";
import { MockupPageMenu, useMockupPages } from "./MockupPageMenu";
import { usePhoneDrawerClose } from "@/ui/workbench/layout/PhoneDrawerContext";
import { lensRuntimeVisitFor, useLensRuntimeOptional } from "@/runtime";
import type { PersistedActionItem } from "@/runtime/types/projects";
import { useSessionStore } from "@/stores/session/store/sessionStore";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { consumeMockupOpenRequest, useMockupOpenRequest } from "@/stores/workbench/mockups";
import { activeProjectIdForRail } from "@/ui/features/projects/rail/projectRailScope";
import { TicketChip } from "@/ui/features/references/chips/kindChips";
import { madeForTwoSizes, useSurfaceHeader, type SurfaceHeaderDeclaration, type SurfaceHeaderItem } from "@/ui/workbench/frame/surfaceHeader";
import { useWholeScreenLeftHosted, useWholeScreenRightHosted, WholeScreenLeftTab } from "@/ui/workbench/wholeScreen";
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
  mergeRunDecisions,
  runApprovalDecisions,
  runApprovalHistory,
  type RunApprovalDecision,
  type RunApprovalEvent,
  sameMockupFamily,
} from "./mockupApproval";
import { useProjectMockups, useTicketDocuments, type MockupCatalogEntry } from "./mockupDiscovery";
import { AUTO_PICK_REASON, autoPickMockupTicket, mockupFolderOf, orderTicketOptions, type MockupTicketPick } from "./ticketAutoPick";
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
import { DesignRunView, type DesignRunHeader } from "./designRun/DesignRunView";
import { parseRunLink, runLink as designRunLink, type DesignRunSelection } from "./designRun/designRunModel";
import { useWholeTicket } from "@/stores/extensions/wholeTicket";
import { useOnScreen } from "@/ui/design/utils/useOnScreen";
import { useDesignRun } from "./designRun/useDesignRun";
import { folderApprovalLink, folderApprovals, folderPageApproval, folderPageState, folderScopeKey } from "./designRun/folderApproval";
import "./mockups.css";

// (C47): the Mock-ups pane. Lens serves the mock-up itself (electron/mockupHost.cjs) and the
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

/** How long a run's ticket lookup may take before Approve says the ticket is not here. */
export const TICKET_LOOKUP_TIMEOUT_MS = 8000;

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
  // Decoding makes new objects; the same snapshot must read as the same document, or every
  // draw would publish a new header, and a header makes Lens draw again.
  const snapshot = instanceState?.snapshot;
  const persistedState = useMemo(() => readMockupsSurfaceState(instanceState), [snapshot]); // eslint-disable-line react-hooks/exhaustive-deps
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

  const [localRun, setLocalRun] = useState(() => ({
    runSelections: persistedState.runSelections,
    runMode: persistedState.runMode,
  }));
  const doc = instanceState ? persistedState.doc : localDoc;
  const runSelections = instanceState ? persistedState.runSelections : localRun.runSelections;
  const runMode = instanceState ? persistedState.runMode : localRun.runMode;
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
  // C47 R: a design run opens by its manifest, its folder or any of its board files.
  const runLink = doc ? parseRunLink(doc.path) : null;
  const runProbePath = doc && view !== "list" ? (runLink?.manifestPath ?? doc.path) : null;
  const { ref: pane, onScreen } = useOnScreen();
  const runLoad = useDesignRun(runProbePath, onScreen);
  const isRun = runLoad.status === "ready";
  // a plain mock-up folder read as boards; approvals stay on each page, nothing is written.
  const isFolderRun = isRun && runLoad.read.derived === true;
  const runProbing = Boolean(runProbePath) && runLoad.status === "probing";
  // C47 R6 rollback: with the run reader off, a run link has no page of its own; show All
  // mock-ups, where the run's boards are listed as ordinary mock-ups.
  const runLinkIsLegacy = Boolean(runLink) && view !== "list" && runLoad.status === "legacy";
  useEffect(() => {
    if (runLinkIsLegacy) setView("list");
  }, [runLinkIsLegacy, setView]);
  const runTarget = useMemo<Partial<DesignRunSelection> | null>(() => {
    if (runLoad.status !== "ready") return null;
    if (runLink && Object.keys(runLink.target).length) return runLink.target;
    return runLoad.read.board ?? null;
  }, [runLoad, runLink?.manifestPath, doc?.path]); // eslint-disable-line react-hooks/exhaustive-deps
  const setRunState = useCallback(
    (patch: { runSelections?: Record<string, DesignRunSelection>; runMode?: "canvas" | "structured" }) => {
      if (instanceState) instanceState.patch(patch);
      else setLocalRun((prev) => ({ ...prev, ...patch }));
    },
    [instanceState],
  );
  const runId = isRun ? runLoad.read.manifest.id : null;
  const runManifestPath = isRun ? `${runLoad.read.root}/design-run.json` : null;
  const handleRunSelection = useCallback(
    (selection: DesignRunSelection) => {
      if (!runId) return;
      const prev = (instanceState ? readMockupsSurfaceState(instanceState).runSelections : runSelections)[runId];
      if (!prev || prev.revision !== selection.revision || prev.screen !== selection.screen ||
          prev.state !== selection.state || prev.viewport !== selection.viewport) {
        const kept = Object.fromEntries(Object.entries(
          instanceState ? readMockupsSurfaceState(instanceState).runSelections : runSelections,
        ).filter(([id]) => id !== runId));
        setRunState({ runSelections: { ...kept, [runId]: selection } });
      }
    },
    [runId, instanceState, runSelections, setRunState],
  );
  // The link's exact target is used once; afterwards the pane's own selection is restored.
  const consumeRunTarget = useCallback(() => {
    if (!doc || !runManifestPath || doc.path === runManifestPath) return;
    const opened = doc;
    setDoc((current) => current && sameDocument(current, opened) ? { ...current, path: runManifestPath } : current);
  }, [doc, runManifestPath, setDoc]);
  const { pages, index, pending, failed, retry } = useMockupPages(isRun || runProbing ? undefined : doc?.path, visit);
  const loadingIndex = index && (pending || failed || pages.length === 1);
  const inMenu = pages.length > 1 && (index || view === "pages");
  const [headerState, setHeaderState] = useState<MockupHeaderState | null>(null);
  // G1 (Operator): a run's header controls live in this pane's own header row.
  const [runHeader, setRunHeader] = useState<DesignRunHeader | null>(null);
  useEffect(() => {
    if (!index || pages.length !== 1) return;
    setDoc((current) => current && sameDocument(current, doc) ? { ...current, path: pages[0]! } : current);
  }, [doc, index, pages, setDoc]);
  // ticket null: the lookup returned, failed or timed out without a ticket (the run's ticket is not here).
  const [lookedUp, setLookedUp] = useState<{ ref: string; visit: number; ticket: PersistedActionItem | null } | null>(null);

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
  // C47 R: a run names its ticket in its manifest; an explicit ticket on the link wins.
  const ticketRef = doc?.ticketId ?? (isRun ? runLoad.read.manifest.ticket ?? undefined : undefined);
  const sharedTicket = ticketRef ? findTicketByIdOrRef(ticketRef, projectMockups.tickets) : null;
  const lookupDone = lookedUp && lookedUp.ref === ticketRef && lookedUp.visit === visit ? lookedUp : null;
  const lookedUpTicket = lookupDone?.ticket ?? null;
  useEffect(() => {
    if (!ticketRef || !lookupRef || visit === null || sharedTicket) return;
    let cancelled = false;
    const settle = (ticket: PersistedActionItem | null) => {
      if (cancelled || lensRuntimeVisitFor(runtime) !== visit) return;
      cancelled = true;
      window.clearTimeout(timer);
      setLookedUp({ ref: ticketRef, visit, ticket });
    };
    // A lookup that never answers ends as "not found" rather than an endless "Looking up…".
    const timer = window.setTimeout(() => settle(null), TICKET_LOOKUP_TIMEOUT_MS);
    void lookupRef(ticketRef)
      .then((res) => settle(res.kind === "task" && res.task ? res.task : null))
      .catch(() => settle(null));
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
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

  const currentWitnessIds = useMemo(
    () => (currentWitness ? new Set(currentWitness.items.map((item) => item.id)) : null),
    [currentWitness],
  );
  const availableTickets = useMemo(
    () => (projectMockups.selectedProjectId ? projectMockups.projectTickets : projectMockups.tickets)
      .filter((ticket) => Boolean(ticket.egregoreProjectId) && Boolean(currentWitnessIds?.has(ticket.id))),
    [projectMockups.selectedProjectId, projectMockups.projectTickets, projectMockups.tickets, currentWitnessIds],
  );

  // with no ticket named, Approve preselects one: (1) the ticket whose Design field links this
  // file or its folder, (2) the `t<N>-…` folder name's ticket, (3) the folder's recorded ticket
  // (catalog). The same matches lead the picker, which stays the fallback (Change).
  const pickerShown = Boolean(isRun && !runLoad.read.manifest.ticket);
  const findByAttachment = Boolean(doc) && (!ticketRef || pickerShown);
  const attachedDocuments = useTicketDocuments(availableTickets, visit, findByAttachment);
  const pickFolder = doc ? mockupFolderOf(doc.path, isRun ? runLoad.read.root : null) : "";
  const autoPick = useMemo(() => {
    if (!doc || !findByAttachment) return { ticket: null, source: null, likely: [] } satisfies MockupTicketPick;
    return autoPickMockupTicket({
      path: doc.path, folder: pickFolder, documents: attachedDocuments, tickets: availableTickets,
      recorded: catalogEntryForDoc?.ticket ?? null,
    });
  }, [doc, findByAttachment, pickFolder, attachedDocuments, availableTickets, catalogEntryForDoc]);

  // The single-page Approve has no Change: a Design-field tie there still asks.
  const designTie = !pickerShown && autoPick.likely.filter((l) => l.source === "design").length > 1;
  const listedTicket = !doc
    ? null
    : ticketRef
      ? sharedTicket ?? lookedUpTicket
      : designTie ? null : autoPick.ticket ?? catalogEntryForDoc?.ticket ?? null;
  const linkedTicket = useWholeTicket(listedTicket, read => read).ticket ?? listedTicket;

  const currentVersionLabel = headerState?.versionLabel ?? (headerState ? `v${headerState.version}` : "v1");
  const docPath = doc?.path;
  const approval = useMemo(
    () => (linkedTicket && docPath ? approvalForTicket(linkedTicket, docPath) : null),
    [linkedTicket, docPath],
  );
  const reviewState = doc
    ? deriveMockupState({
        path: doc.path,
        versionLabel: currentVersionLabel,
        sourceHash: headerState?.sourceHash,
        approval,
      })
    : "in-review";

  const canRecord = Boolean(review && currentWitness &&
    (!linkedTicket || (linkedTicket.egregoreProjectId && Boolean(currentWitnessIds?.has(linkedTicket.id)))));
  // 6.1: run approvals. Each revision's newest decision is approved only while its scope
  // hash equals the revision's current scope; otherwise it is superseded and never borrowed.
  const [runApproval, setRunApproval] = useState<{
    approved: Set<string>; superseded: Set<string>; history: RunApprovalEvent[]; key: string; forKey: string;
  }>(
    () => ({ approved: new Set(), superseded: new Set(), history: [], key: "", forKey: "" }),
  );
  const runRoot = isRun ? runLoad.read.root : null;
  const runGeneration = isRun ? runLoad.read.manifest.generation : 0;
  const reviewRuntime = runtime?.comments?.review;
  const [runApprovalSerial, setRunApprovalSerial] = useState(0);
  // HOLD r2 (Sender): approvals belong to one run, project and ticket. Choosing another ticket for a
  // ticketless run never borrows the first ticket's approvals or history.
  const runApprovalKey = runRoot && linkedTicket ? `${linkedTicket.egregoreProjectId ?? ""}|${linkedTicket.id}|${runRoot}` : "";
  // Decisions this window wrote, until the ticket read carries them (mergeRunDecisions).
  const [writtenRunDecisions, setWrittenRunDecisions] = useState<{ key: string; decisions: RunApprovalDecision[] }>(
    () => ({ key: "", decisions: [] }),
  );
  const runApprovalCurrent = runApproval.forKey === runApprovalKey && runApprovalKey !== "";
  const shownRunApproval = runApprovalCurrent ? runApproval : { approved: new Set<string>(), superseded: new Set<string>(), history: [] as RunApprovalEvent[] };
  const runManifest = isRun ? runLoad.read.manifest : null;
  useEffect(() => {
    if (isFolderRun && runRoot && linkedTicket && reviewRuntime && runManifest) {
      // A folder's approvals are the single-page viewer's, one per page; checked against each page's latest.
      let live = true;
      void folderApprovals(linkedTicket, runManifest, runRoot, reviewRuntime.open).then((rows) => {
        if (live) setRunApproval({ ...rows, key: `${runRoot}:${runGeneration}:${runApprovalSerial}`, forKey: runApprovalKey });
      });
      return () => {
        live = false;
      };
    }
    if (isFolderRun || !runRoot || !linkedTicket || !reviewRuntime?.runScope) {
      setRunApproval({ approved: new Set(), superseded: new Set(), history: [], key: "", forKey: "" });
      return;
    }
    let live = true;
    const written = writtenRunDecisions.key === runApprovalKey ? writtenRunDecisions.decisions : [];
    const all = mergeRunDecisions(runApprovalDecisions(linkedTicket, runRoot), written);
    const history = runApprovalHistory(all);
    const decisions = all.filter((d) => d.approved);
    void Promise.all(decisions.map(async (d) => {
      const now = await reviewRuntime.runScope({ path: `${runRoot}/design-run.json`, revision: d.revision, write: false })
        .catch(() => null);
      return { revision: d.revision, current: now?.sourceHash === d.hash };
    })).then((rows) => {
      if (!live) return;
      setRunApproval({
        approved: new Set(rows.filter((r) => r.current).map((r) => r.revision)),
        superseded: new Set(rows.filter((r) => !r.current).map((r) => r.revision)),
        history,
        key: `${runRoot}:${runGeneration}:${runApprovalSerial}`,
        forKey: runApprovalKey,
      });
    });
    return () => {
      live = false;
    };
  }, [runRoot, runGeneration, linkedTicket, reviewRuntime, runApprovalSerial, writtenRunDecisions, runApprovalKey, isFolderRun, runManifest]);
  const runApproveUnavailable = !isRun ? undefined
    : isFolderRun && !ticketRef && !linkedTicket ? "Choose a ticket to record approval on."
    : !ticketRef && !isFolderRun && !linkedTicket ? "This mock-up names no ticket to record approval on."
    : !linkedTicket ? (lookupDone || !lookupRef ? `Ticket ${ticketRef} is not in this project.` : "Looking up the mock-up's ticket…")
    : !canRecordForRun() ? "Wait for the current Action Board ticket before recording approval."
    : !runApprovalCurrent ? "Checking this ticket's approvals…"
    : undefined;
  function canRecordForRun() {
    return Boolean(review && currentWitness && linkedTicket?.egregoreProjectId && Boolean(currentWitnessIds?.has(linkedTicket.id)));
  }
  const handleRunApprove = useCallback(async (revision: string, expectedHash?: string, shownTicket?: string | null) => {
    const ticket = linkedTicket;
    // record on exactly the ticket the sheet showed; a preselect that moved since refuses.
    if (shownTicket !== undefined && (!ticket || shownTicket !== (ticket.ref ?? ticket.id))) {
      throw new Error("The ticket changed. Check it and approve again.");
    }
    if (!ticket || !runRoot || !review || visit === null || readBundledBoardIntegration() !== board ||
        lensRuntimeVisitFor(runtime) !== visit) {
      throw new Error("The Action Board changed or is unavailable. Open the current mock-up and try again.");
    }
    const latestRead = witnessPort?.getSnapshot();
    if (!latestRead || latestRead.visit !== visit || ticketSource?.readStatus?.()?.state !== "current" ||
        !latestRead.items.includes(ticket) || !ticketSource.getSnapshot().includes(ticket)) {
      throw new Error("Wait for the current Action Board ticket before recording approval.");
    }
    const addLink = runtime?.actionItems?.addBoardLink;
    if (isFolderRun && runManifest && addLink && reviewRuntime) {
      // the same link the single-page Approve writes, on this page's file and version.
      if (!runApprovalCurrent) throw new Error("Checking this ticket's approvals… Try again in a moment.");
      const page = await folderPageState(reviewRuntime.open, runManifest, runRoot, revision);
      if (expectedHash !== undefined && folderScopeKey(page) !== expectedHash) {
        setRunApprovalSerial((n) => n + 1);
        throw new Error("This page changed after this sheet opened. Review it again before approving.");
      }
      const approved = !runApproval.approved.has(revision);
      const prior = folderPageApproval(ticket, page.path);
      await addLink(folderApprovalLink(ticket, page, {
        approved, now: new Date(), ...(!approved && prior ? { reopenedFrom: prior.approvedAt } : {}),
      }));
      if (readBundledBoardIntegration() !== board || lensRuntimeVisitFor(runtime) !== visit) return;
      await ticketSource.refresh();
      if (!doc?.ticketId) {
        const opened = doc;
        setDoc((prev) => prev && sameDocument(prev, opened) ? { ...prev, ticketId: ticket.ref ?? ticket.id } : prev);
      }
      setRunApprovalSerial((n) => n + 1);
      return;
    }
    if (!addLink || !reviewRuntime?.runScope) throw new Error("This Board does not support versioned approvals.");
    if (!runApprovalCurrent) throw new Error("Checking this ticket's approvals… Try again in a moment.");
    // HOLD r2: the scope approved is the scope the sheet showed. A change in between refuses.
    if (expectedHash !== undefined) {
      const preview = await reviewRuntime.runScope({ path: `${runRoot}/design-run.json`, revision, write: false });
      if (preview.sourceHash !== expectedHash) {
        setRunApprovalSerial((n) => n + 1);
        throw new Error(`${preview.label} changed after this sheet opened. Review it again before approving.`);
      }
    }
    // The scope is written first; a failed link leaves the ticket unchanged and the file unreferenced.
    const scope = await reviewRuntime.runScope({ path: `${runRoot}/design-run.json`, revision, write: true });
    if (expectedHash !== undefined && scope.sourceHash !== expectedHash) {
      setRunApprovalSerial((n) => n + 1);
      throw new Error(`${scope.label} changed after this sheet opened. Review it again before approving.`);
    }
    const approved = !runApproval.approved.has(revision);
    const now = new Date();
    // Reopen review keeps when the approval was made, so Run history lists it and the reopen.
    const written = writtenRunDecisions.key === runApprovalKey ? writtenRunDecisions.decisions : [];
    const prior = mergeRunDecisions(runApprovalDecisions(ticket, runRoot), written).find((d) => d.revision === revision);
    const reopenedFrom = !approved && prior?.approved ? prior.at : undefined;
    await addLink(buildMockupApprovalLink(ticket, {
      path: scope.path, versionLabel: scope.label, sourceHash: scope.sourceHash, approved, now,
      ...(reopenedFrom ? { reopenedFrom } : {}),
    }));
    const decision: RunApprovalDecision = {
      revision, scopePath: scope.path, hash: scope.sourceHash ?? "", approved, at: now.toISOString(),
      ...(reopenedFrom ? { reopenedAt: now.toISOString(), previouslyApprovedAt: reopenedFrom } : {}),
      ...(approved && prior?.reopenedAt ? { reopenedAt: prior.reopenedAt } : {}),
      ...(approved && prior?.previouslyApprovedAt ? { previouslyApprovedAt: prior.previouslyApprovedAt } : {}),
    };
    setWrittenRunDecisions((prev) => ({
      key: runApprovalKey,
      decisions: [...(prev.key === runApprovalKey ? prev.decisions.filter((d) => d.revision !== revision) : []), decision],
    }));
    if (readBundledBoardIntegration() !== board || lensRuntimeVisitFor(runtime) !== visit) return;
    await ticketSource.refresh();
    setRunApprovalSerial((n) => n + 1);
  }, [linkedTicket, runRoot, review, visit, board, runtime, witnessPort, ticketSource, reviewRuntime, runApproval, writtenRunDecisions, runApprovalKey, runApprovalCurrent, isFolderRun, runManifest, doc, setDoc]);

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

  // C47 R6: a run's card says Approved only while an approved scope still matches (as the header).
  const [catalogCheck, setCatalogCheck] = useState<Record<string, MockupCatalogEntry["state"]>>({});
  useEffect(() => {
    const api = runtime?.comments?.review;
    const runs = projectMockups.catalog.filter((entry) => entry.runApprovals?.length);
    if (!api?.runScope || !runs.length) return;
    let live = true;
    void Promise.all(runs.map(async (entry) => {
      const checks = await Promise.all(entry.runApprovals!.map((a) =>
        api.runScope({ path: `${a.root}/design-run.json`, revision: a.revision, write: false })
          .then((now) => now.sourceHash === a.hash, () => false)));
      return [entry.id, checks.some(Boolean) ? "approved" : "superseded"] as const;
    })).then((rows) => {
      if (live) setCatalogCheck(Object.fromEntries(rows));
    });
    return () => {
      live = false;
    };
  }, [projectMockups.catalog, runtime]);
  const verifiedCatalog = useMemo(
    () => projectMockups.catalog.map((entry) => (catalogCheck[entry.id] ? { ...entry, state: catalogCheck[entry.id]! } : entry)),
    [projectMockups.catalog, catalogCheck],
  );

  const hasBrowsableProject = projectMockups.projects.length > 0 || projectMockups.catalog.length > 0;
  const leftHosted = useWholeScreenLeftHosted("mockups");
  const rightHosted = useWholeScreenRightHosted("notes");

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
    if (doc && isRun) {
      // G1 (Operator: "We don't want double headers"): the run's controls are items of Lens's own pane
      // header; the run draws no header bar. Run options join the frame's ⋯ menu, beside Copy link.
      const items: SurfaceHeaderItem[] = runHeader ? [
        ...(!leftHosted
          ? [{ id: "navigator", kind: "item" as const, display: "icon" as const, label: "Navigator", icon: <PanelLeft size={14} aria-hidden />,
              pressed: runHeader.navOpen, onSelect: runHeader.onToggleNav }]
          : []),
        { id: "view", kind: "tool", label: "View", fold: 3, options: [
          { id: "canvas", label: "Canvas", icon: <LayoutGrid size={14} aria-hidden />, selected: runHeader.mode === "canvas", onSelect: () => runHeader.onMode("canvas") },
          { id: "structured", label: "Structured", icon: <ListTree size={14} aria-hidden />, selected: runHeader.mode === "structured", onSelect: () => runHeader.onMode("structured") },
        ] },
        ...(!rightHosted
          ? [{ id: "notes", kind: "tool" as const, label: "Notes", icon: <MessageSquare size={14} aria-hidden />,
              ...(runHeader.openNotes > 0 ? { state: String(runHeader.openNotes) } : {}),
              pressed: runHeader.notesOpen, onSelect: runHeader.onToggleNotes }]
          : []),
        { id: "approve", kind: "tool", label: runHeader.approved ? "Approved" : "Approve", icon: <Check size={14} aria-hidden />,
          display: "chip", ...(runHeader.approved ? { tone: "positive" as const } : {}), onSelect: runHeader.onApprove },
        { id: "run-history", kind: "tool", label: "Version history", icon: <History size={14} aria-hidden />, fold: "always", onSelect: runHeader.onHistory },
        ...(isFolderRun ? [] : [{ id: "branch", kind: "tool" as const, label: runHeader.branchLabel, icon: <GitFork size={14} aria-hidden />, fold: "always" as const, onSelect: runHeader.onBranch }]),
      ] : [];
      return {
        identity: {
          title: runLoad.read.manifest.title,
          ...(runLoad.read.manifest.ticket ? { crumb: runLoad.read.manifest.ticket } : {}),
          leading: (
            <button type="button" className="lens-surface-frame-item-button mockups-list-toggle"
              aria-label="All mock-ups" title="All mock-ups" onClick={() => setView("list")}>
              <LayoutGrid aria-hidden size={14} />
            </button>
          ),
        },
        ...(items.length ? { items } : {}),
        link: designRunLink(`${runLoad.read.root}/design-run.json`),
      };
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
        hideNotesButton: rightHosted,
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
    isRun,
    isFolderRun,
    runHeader,
    runLoad,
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
    leftHosted,
    rightHosted,
  ]);
  const hasFrameHeader = useSurfaceHeader(useMemo(() => madeForTwoSizes(header), [header]));

  return (
    <section aria-label="Mock-ups" className="mockups-surface" data-testid="mockups-surface" ref={pane}>
      {!isRun && doc && view === "canvas" && (verifiedCatalog.length > 0 || pages.length > 1) ? (
        <WholeScreenLeftTab id="mockups" label="Mock-ups" Icon={LayoutGrid}>
          <div className="mockups-rail-list" role="navigation" aria-label="Mock-ups">
            {pages.length > 1 ? (
              pages.map((pagePath) => {
                const active = normalizeMockupPath(pagePath) === normalizeMockupPath(doc.path);
                return (
                  <button
                    key={pagePath}
                    type="button"
                    className={`mockups-rail-item${active ? " is-active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => {
                      if (pagePath !== doc.path) {
                        setHeaderState(null);
                        setDoc({ ...doc, path: pagePath });
                      }
                    }}
                  >
                    <LayoutGrid aria-hidden="true" size={15} />
                    <span>{mockupName(pagePath)}</span>
                  </button>
                );
              })
            ) : (
              verifiedCatalog.map((entry) => {
                const active = normalizeMockupPath(entry.path) === normalizeMockupPath(doc.path);
                return (
                  <button
                    key={entry.id}
                    type="button"
                    className={`mockups-rail-item${active ? " is-active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => openCatalogEntry(entry)}
                  >
                    <LayoutGrid aria-hidden="true" size={15} />
                    <span>{mockupName(entry.path)}</span>
                  </button>
                );
              })
            )}
          </div>
        </WholeScreenLeftTab>
      ) : null}
      {closeDrawer && doc && isRun ? (
        // G6 (Operator, as G1): Lens's own drawer header; the run's controls sit in it, no header below.
        <header data-phone-drawer-header="mockups">
          {header.identity?.leading}
          {runHeader ? (
            <button type="button" aria-label="Navigator" aria-pressed={runHeader.navOpen} onClick={runHeader.onToggleNav}>
              <PanelLeft aria-hidden size={18} />
            </button>
          ) : null}
          <strong>{runLoad.read.manifest.title}</strong>
          {runHeader ? (
            <>
              <button type="button" aria-label={runHeader.mode === "canvas" ? "Structured" : "Canvas"}
                onClick={() => runHeader.onMode(runHeader.mode === "canvas" ? "structured" : "canvas")}>
                {runHeader.mode === "canvas" ? <ListTree aria-hidden size={18} /> : <LayoutGrid aria-hidden size={18} />}
              </button>
              <button type="button" aria-label="Notes" aria-pressed={runHeader.notesOpen} onClick={runHeader.onToggleNotes}>
                <MessagesSquare aria-hidden size={18} />
              </button>
              <button type="button" aria-label={runHeader.approved ? "Approved" : "Approve"} onClick={runHeader.onApprove}>
                <Check aria-hidden size={18} />
              </button>
            </>
          ) : null}
          <button type="button" aria-label="Close mock-ups drawer" onClick={closeDrawer}>
            <X aria-hidden="true" size={18} />
          </button>
        </header>
      ) : closeDrawer && (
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
          entries={verifiedCatalog}
          error={projectMockups.error}
          loading={projectMockups.loading}
          linksMissing={projectMockups.tickets.some(ticket => ticket.lean)}
          onOpenMockup={openCatalogEntry}
          onSelectProject={projectMockups.setSelectedProjectId}
          projects={projectMockups.projects}
          selectedProjectId={projectMockups.selectedProjectId}
        />
      ) : doc && isRun ? (
        <DesignRunView
          key={runLoad.read.manifest.id}
          run={runLoad.read.manifest}
          root={runLoad.read.root}
          onScreen={onScreen}
          manifestPath={runManifestPath!}
          target={runTarget}
          lastSelection={runSelections[runLoad.read.manifest.id] ?? null}
          onSelectionChange={handleRunSelection}
          onTargetConsumed={consumeRunTarget}
          mode={runMode}
          onModeChange={(mode) => setRunState({ runMode: mode })}
          warning={runLoad.read.warning ?? null}
          broken={runLoad.read.broken ?? {}}
          approved={shownRunApproval.approved}
          superseded={shownRunApproval.superseded}
          approvalHistory={shownRunApproval.history}
          scopeHash={isFolderRun && reviewRuntime && runRoot
            ? async (revision: string) => folderScopeKey(await folderPageState(reviewRuntime.open, runLoad.read.manifest, runRoot, revision))
            : reviewRuntime?.runScope && runRoot
            ? async (revision: string) => (await reviewRuntime.runScope!({ path: `${runRoot}/design-run.json`, revision, write: false })).sourceHash
            : undefined}
          onReviewChange={() => setRunApprovalSerial((n) => n + 1)}
          onApprove={runApproveUnavailable ? undefined : handleRunApprove}
          approveUnavailable={runApproveUnavailable}
          {...(!runLoad.read.manifest.ticket ? {
            ticketPicker: {
              options: orderTicketOptions(availableTickets, autoPick.likely),
              value: doc.ticketId ?? (linkedTicket ? linkedTicket.ref ?? linkedTicket.id : null),
              reason: !ticketRef && linkedTicket && autoPick.ticket === linkedTicket && autoPick.source
                ? AUTO_PICK_REASON[autoPick.source] : null,
              onChoose: (id: string) => setDoc((prev) => prev && sameDocument(prev, doc) ? { ...prev, ticketId: id } : prev),
            },
          } : {})}
          newer={runLoad.newer?.manifest ?? null}
          onAdoptNewer={runLoad.adopt}
          onRunRefresh={runLoad.reload}
          canBranch={!isFolderRun}
          onBranch={isFolderRun ? undefined : async (fromRevision, name) => {
            const api = runtime?.comments?.review;
            if (!api?.branchRun || runLoad.status !== "ready") throw new Error("Branching is unavailable in this window.");
            const read = await api.branchRun({
              path: `${runLoad.read.root}/design-run.json`,
              fromRevision,
              name,
              expectedGeneration: runLoad.read.manifest.generation,
            });
            runLoad.replace(read);
            return read.created ?? "";
          }}
          sourceAgent={doc.sourceAgent ?? null}
          onHeaderChange={setRunHeader}
        />
      ) : runProbing ? (
        <PageComing className="mockups-coming" shape="cards" label="Opening mock-up…" />
      ) : doc && runLink && runLoad.status === "error" ? (
        // A run with no valid generation (e.g. an empty manifest): say why, in the pane's own
        // empty state, instead of treating the manifest as an unsupported file.
        <div className="mockups-empty">
          <p role="alert">{runLoad.message}</p>
          <button className="mockups-empty-browse" onClick={runLoad.reload} type="button">Try again</button>
        </div>
      ) : index && failed ? (
        <div className="mockups-empty">
          <p role="alert">Could not list mock-up pages.</p>
          <button className="mockups-empty-browse" onClick={retry} type="button">Try again</button>
        </div>
      ) : loadingIndex ? (
        <PageComing className="mockups-coming" shape="cards" label="Opening mock-up…" />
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
      {!closeDrawer && doc && view === "canvas" && !isRun && !runProbing && !loadingIndex && !inMenu ? (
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
