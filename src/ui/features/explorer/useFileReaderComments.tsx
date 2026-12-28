// Comments in the Files reader: the host side. It picks the file that can
// carry comments (a current, rendered Markdown file), watches it through the
// comments port, builds the delivery of the file's project (the project whose
// linked folder holds it, else the active project) and owns what the side
// pane shows.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import type { WorkspaceFileReadResult, ToolCallChip } from "@/lib/types";
import type { SessionMeta } from "@/runtime/types/sessions";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { IconButton } from "@/ui/design/primitives";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { useOperatorIdentity } from "@/stores/extensions/operatorIdentity";
import { useSessionStore } from "@/stores/session/sessions";
import { useSessionStore as useSessionSliceStore } from "@/stores/session/store/sessionStore";
import { useLayoutPort } from "@/stores/workbench/layout";
import {
  AUTO_PICK_OWNER_ENABLED,
  canSend,
  CommentPanelStateProvider,
  detachedListItem,
  fileOwnerForTarget,
  FileChangeLog,
  FileCommentPanel,
  FileNotesRail,
  EarlierFileComments,
  FileOwnerChip,
  FileOwnershipBar,
  useFileComments,
  useFileOwnership,
  useResolvedFold,
  useUnfinishedComments,
  useWaitingElsewhere,
  WaitingElsewhere,
  movedPlacement,
  placeGone,
  placeScope,
  wholeFilePlace,
  type FileCommentFocus,
  type FileOwnerAutoPickCandidate,
  type FileReaderComments,
} from "@/ui/features/comments/fileReader";
import { activeProjectIdForRail } from "@/ui/features/projects/rail/projectRailScope";
import { contentTypeFor } from "./browserTabs";
import { useCrossProjectCommentDelivery } from "./crossProjectCommentDelivery";
import { isAbsolutePath, otherPlaces } from "@/files/paths";

/** Text files shown as rendered Markdown or in the code view carry comments. */
const COMMENTABLE_TYPES = new Set(["markdown", "code", "html"]);

export function commentablePath(file: WorkspaceFileReadResult | null, historical: boolean): string | null {
  if (!file || historical || file.binary || !isAbsolutePath(file.path)) return null;
  const route = contentTypeFor(file.path);
  return typeof route !== "string" && COMMENTABLE_TYPES.has(route.fileType) ? file.path : null;
}

const WRITE_TOOL_NAME = /(?:^|[\W_])(edit|write|create|apply_patch|patch|multi_edit|notebook_edit|replace_file_content)(?:$|[\W_])/i;

function stringField(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function toolCallTargetPath(chip: ToolCallChip): string | null {
  const params = chip.params ?? {};
  return (
    stringField(params.path) ??
    stringField(params.file_path) ??
    stringField(params.filePath) ??
    stringField(params.file) ??
    stringField(params.target_path) ??
    stringField(params.Path)
  );
}

function isFileWriteToolCall(chip: ToolCallChip): boolean {
  if (chip.status !== "done") return false;
  const op = [
    chip.name,
    stringField(chip.params?.operation) ?? "",
    stringField(chip.params?.action) ?? "",
    stringField(chip.params?.mode) ?? "",
  ].join(" ");
  return WRITE_TOOL_NAME.test(op);
}

function surfaceConversationCandidate(
  surface: SurfaceInstance | null,
  currentSessionId: string | null,
  sessions: readonly SessionMeta[],
): FileOwnerAutoPickCandidate | null {
  if (!surface) return null;
  if (
    surface.kind === "extension" &&
    surface.extensionId === "lens.nexus" &&
    surface.extensionSurfaceId === "nexus-conversation"
  ) {
    const bindingTarget = surface.chatBinding?.target;
    const mode = stringField(surface.params?.mode) ?? stringField(bindingTarget?.mode);
    const viewAs = stringField(surface.params?.me) ?? stringField(bindingTarget?.me);
    const node = stringField(surface.params?.node) ?? stringField(bindingTarget?.node);
    const agentId = stringField(surface.params?.agentId) ?? stringField(bindingTarget?.agentId);
    const gatewayUrl = stringField(surface.params?.gatewayUrl) ?? stringField(bindingTarget?.gatewayUrl);
    const target = stringField(surface.params?.target) ?? stringField(bindingTarget?.target);
    const projectId = stringField(surface.params?.projectId);
    if (viewAs || (mode !== "dm" && mode !== "session")) return null;
    if (node || target?.includes("@")) return null;
    if (!agentId || !gatewayUrl) return null;
    return {
      tier: 2,
      reason: "active conversation",
      agentId,
      agentName: target,
      projectId,
      source: gatewayUrl,
      node: null,
    };
  }
  if (surface.kind === "chat") {
    const sid = surface.sessionId ?? currentSessionId;
    const meta = sid ? sessions.find((candidate) => candidate.id === sid) ?? null : null;
    if (!meta || !meta.agent_id) return null;
    return {
      tier: 2,
      reason: "active conversation",
      agentId: meta.agent_id,
      agentName: meta.agent_name ?? null,
      projectId: meta.project_id ?? null,
    };
  }
  return null;
}

function useActiveSurfaceContext(): {
  activeProjectId: string | null;
  conversationCandidates: FileOwnerAutoPickCandidate[];
  sessions: SessionMeta[];
  toolCalls: readonly ToolCallChip[];
} {
  const layout = useLayoutPort();
  const sessionState = useSessionStore() as {
    sessionId?: string | null;
    activeSessionMeta?: SessionMeta | null;
    toolCalls?: readonly ToolCallChip[];
  };
  const sliceMap = useSessionSliceStore((state) => state.sessions);
  const sessionId = sessionState.sessionId ?? null;
  const activeSessionMeta = sessionState.activeSessionMeta ?? null;
  const toolCalls = sessionState.toolCalls ?? [];

  const sessions = useMemo<SessionMeta[]>(() => {
    const byId = new Map<string, SessionMeta>();
    for (const slice of Object.values(sliceMap)) {
      if (slice?.meta) byId.set(slice.meta.id, slice.meta);
    }
    if (activeSessionMeta) byId.set(activeSessionMeta.id, activeSessionMeta);
    return [...byId.values()];
  }, [activeSessionMeta, sliceMap]);

  const mainId = layout.state.regions.main.activeSurfaceId;
  const rightId = layout.state.regions.right?.activeSurfaceId ?? null;
  const mainSurface = mainId ? layout.state.surfaces[mainId] ?? null : null;
  const rightSurface = rightId ? layout.state.surfaces[rightId] ?? null : null;

  const activeProjectId =
    activeProjectIdForRail({
      currentSessionId: sessionId,
      sessions,
      surface: mainSurface,
    }) ??
    activeProjectIdForRail({
      currentSessionId: sessionId,
      sessions,
      surface: rightSurface,
    });

  const conversationCandidates = useMemo(() => {
    const found: FileOwnerAutoPickCandidate[] = [];
    for (const surface of [mainSurface, rightSurface]) {
      const candidate = surfaceConversationCandidate(surface, sessionId, sessions);
      if (candidate) found.push(candidate);
    }
    return found;
  }, [mainSurface, rightSurface, sessionId, sessions]);

  return {
    activeProjectId,
    conversationCandidates,
    sessions,
    toolCalls,
  };
}

/**
 * The window's active project, as the projects rail scopes to it: the
 * project of the main (or right) surface (a project dashboard or other
 * project-scoped surface), or of the chat session shown there.
 */
export function useActiveProjectId(): string | null {
  return useActiveSurfaceContext().activeProjectId;
}

/**
 * Whose agents a file's comments can be sent to: the project whose linked
 * folder holds the file; once the backend has said there is none, the
 * active project (its manager is then preselected like any task's).
 */
export function fileCommentProjectId({
  fileProjectId,
  settled,
  activeProjectId,
}: {
  fileProjectId: string | null;
  settled: boolean;
  activeProjectId: string | null;
}): string | null {
  if (fileProjectId) return fileProjectId;
  return settled ? activeProjectId : null;
}

/** A persisted owner and its live delivery route for one confirmed non-project file. */
/** A project file's assigned owner as resolved against the project's linked agents. */
export type ProjectFileOwner = { path: string; target: CommentDeliveryTarget | null };

export type StandaloneFileAgent = {
  path: string;
  delivery: CommentDelivery | null;
  target: CommentDeliveryTarget | null;
  saving: boolean;
  selectOwner(linkId: string): void;
};

export type RequestedFileThreadFocus = Readonly<{
  path: string;
  threadAlias: string;
  nonce: number;
}>;

export function useFileReaderComments({
  file,
  historical,
  refreshFile,
  onScreen = true,
  requestedThreadFocus = null,
  column = null,
  alwaysOpenOverview = false,
  onCloseHost,
}: {
  file: WorkspaceFileReadResult | null;
  /** An earlier version is shown: no comments on it. */
  historical: boolean;
  refreshFile: (path: string) => Promise<unknown>;
  onScreen?: boolean;
  requestedThreadFocus?: RequestedFileThreadFocus | null;
  /** The pane's own column of comments, in place of the notes rail. */
  column?: Readonly<{
    /** It stands beside the file, so it stays when another file is shown. */
    keepOpen: boolean;
    openPaths: readonly string[];
    onOpenFile: (path: string) => void;
  }> | null;
  /** Keep the comments overview built while hosted inside the whole-screen right drawer. */
  alwaysOpenOverview?: boolean;
  /** Optional host callback invoked when the panel closes while externally hosted. */
  onCloseHost?: () => void;
}): {
  margin: FileReaderComments | null;
  panel: ReactNode;
  panelOpen: boolean;
  commentCount: number;
  canTogglePanel: boolean;
  togglePanel: () => void;
  close: () => void;
  /** Other open files with comments that wait, for the foot of the column. */
  waitingElsewhere: ReactNode;
  ownerControl: ReactNode;
  ownerPickerOpen: boolean;
  ownershipBar: ReactNode;
  standaloneAgent: StandaloneFileAgent | null;
  /** A project file's assigned owner, for the review host. */
  projectFileOwner: ProjectFileOwner | null;
} {
  const port = useRuntimeCommentsPort();
  const path = commentablePath(file, historical);
  const ownerPath = !historical && isAbsolutePath(file?.path) ? file.path : null;
  const reload = useCallback(() => {
    const targetPath = path ?? ownerPath;
    if (targetPath) void refreshFile(targetPath).catch(() => undefined);
  }, [ownerPath, path, refreshFile]);
  const comments = useFileComments(port, path, reload, file?.contents, onScreen);
  const {
    activeProjectId,
    conversationCandidates,
    sessions,
    toolCalls,
  } = useActiveSurfaceContext();
  const ownerVisit = useMemo(() => ({ path: ownerPath, port }), [ownerPath, port]);
  const [ownerProjectState, setOwnerProjectState] = useState<{
    visit: typeof ownerVisit;
    projectId: string | null;
  } | null>(null);
  const ownerProject = ownerProjectState?.visit === ownerVisit ? ownerProjectState : null;
  const effectiveFileProjectId = comments.projectSettled
    ? comments.projectId
    : ownerProject?.projectId ?? null;
  const effectiveSettled = comments.projectSettled || ownerProject !== null;
  const ownershipSupported = Boolean(ownerPath && typeof port?.getFileOwner === "function");
  // With the current owner port, file membership determines routing. Merely
  // opening an external file beside a project's chat cannot grant delivery
  // to that project or select its manager as the file's owner.
  const standalone = ownershipSupported && effectiveSettled && effectiveFileProjectId === null;
  const projectId = standalone ? null : fileCommentProjectId({
    fileProjectId: effectiveFileProjectId,
    settled: effectiveSettled,
    activeProjectId,
  });
  const projectDelivery = useProjectCommentDelivery({ projectId });
  const crossProjectEnabled = effectiveSettled && projectId === null;
  const crossProjectDelivery = useCrossProjectCommentDelivery({
    enabled: crossProjectEnabled,
    includeRoster: standalone,
  });
  const delivery: CommentDelivery | null = projectId
    ? projectDelivery
    : crossProjectEnabled
      ? crossProjectDelivery
      : null;
  // C053: handle-only owner hints (e.g. legacy `.mockup-owner` with `recipient: null`)
  // may resolve only within an active/file project, never across all-project fallback targets.
  const allowHandleOnlyOwnerResolution = Boolean(projectId);

  const autoPickCandidates = useMemo<FileOwnerAutoPickCandidate[]>(() => {
    if (!AUTO_PICK_OWNER_ENABLED) return [];
    const candidates: FileOwnerAutoPickCandidate[] = [];
    if (ownerPath && toolCalls.length > 0) {
      for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
        const chip = toolCalls[index]!;
        if (!isFileWriteToolCall(chip)) continue;
        if (toolCallTargetPath(chip) !== ownerPath) continue;
        const sid = stringField(chip.sessionId);
        const meta = sid ? sessions.find((candidate) => candidate.id === sid) ?? null : null;
        if (meta && meta.agent_id) {
          candidates.push({
            tier: 1,
            reason: "wrote or edited this file",
            agentId: meta.agent_id,
            agentName: meta.agent_name ?? null,
            projectId: meta.project_id ?? null,
          });
          break;
        }
      }
    }
    candidates.push(...conversationCandidates);
    return candidates;
  }, [conversationCandidates, ownerPath, sessions, toolCalls]);

  const ownership = useFileOwnership({
    port,
    path: ownerPath,
    marks: comments.marks,
    delivery,
    allowHandleOnlyOwnerResolution,
    autoPickCandidates,
    lastSent: comments.lastSent,
    onCommentsUpdated: comments.refresh,
  });
  useEffect(() => {
    if (!ownerPath || !ownership.ownership || ownership.ownership.path !== ownerPath) return;
    const projectId = ownership.ownership.projectId;
    setOwnerProjectState((current) =>
      current?.visit === ownerVisit && current.projectId === projectId
        ? current
        : { visit: ownerVisit, projectId },
    );
  }, [ownerPath, ownerVisit, ownership.ownership]);
  const selectStandaloneOwner = useCallback((linkId: string) => {
    if (!standalone || ownership.saving) return;
    const target = delivery?.targets.find((entry) => entry.linkId === linkId);
    if (target) void ownership.setOwner(fileOwnerForTarget(target));
  }, [delivery, ownership.saving, ownership.setOwner, standalone]);
  const standaloneAgent = useMemo<StandaloneFileAgent | null>(() => standalone && ownerPath ? {
    path: ownerPath,
    delivery: delivery ? {
      ...delivery,
      targets: delivery.targets.filter((target) => !target.shadowedByRoster || target === ownership.ownerTarget),
    } : null,
    target: ownership.saving ? null : ownership.ownerTarget,
    saving: ownership.saving,
    selectOwner: selectStandaloneOwner,
  } : null, [
    standalone, ownerPath, delivery, ownership.ownerTarget,
    ownership.saving, selectStandaloneOwner,
  ]);
  // (real-app B): a project file's owner, for the review host's routing.
  const projectFileOwner = useMemo<ProjectFileOwner | null>(
    () => (!standalone && ownerPath ? { path: ownerPath, target: ownership.saving ? null : ownership.ownerTarget } : null),
    [standalone, ownerPath, ownership.ownerTarget, ownership.saving],
  );
  const [ownerPickerOpen, setOwnerPickerOpen] = useState(false);
  useEffect(() => {
    setOwnerPickerOpen(false);
  }, [ownerPath]);
  // A new thread on a file in no linked folder names the project whose
  // agents it offers; a linked folder's project is the backend's to find.
  const subjectProjectId = effectiveFileProjectId ? null : projectId;
  const [focus, setFocus] = useState<FileCommentFocus | null>(null);
  const inColumn = column !== null;
  const [columnOpen, setColumnOpen] = useState(false);
  const keepColumn = useRef(false);
  keepColumn.current = column?.keepOpen ?? false;
  const [overviewOpenPath, setOverviewOpenPath] = useState<string | null>(null);
  // The code view's refusal of new exact-line comments (draft differs from the saved file).
  const [sourceBlocked, setSourceBlocked] = useState<string | null>(null);
  useEffect(() => {
    setFocus((current) => (current && current.path === path ? current : null));
    setOverviewOpenPath((current) => (current === path ? current : null));
    setSourceBlocked(null);
    if (!keepColumn.current) setColumnOpen(false);
  }, [path]);
  const handledThreadFocusNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (
      !requestedThreadFocus ||
      !path ||
      requestedThreadFocus.path !== path ||
      handledThreadFocusNonceRef.current === requestedThreadFocus.nonce
    ) {
      return;
    }
    handledThreadFocusNonceRef.current = requestedThreadFocus.nonce;
    setOverviewOpenPath(null);
    setFocus({
      kind: "thread",
      path,
      threadAlias: requestedThreadFocus.threadAlias,
    });
  }, [path, requestedThreadFocus]);
  const close = useCallback(() => {
    setFocus(null);
    setOverviewOpenPath(null);
    setColumnOpen(false);
    onCloseHost?.();
  }, [onCloseHost]);
  // A fresh read of the saved file (also refreshing what the reader shows).
  const readSaved = useCallback(async () => {
    if (!path) return null;
    const read = (await refreshFile(path)) as Partial<WorkspaceFileReadResult> | null | undefined;
    return read && read.path === path && typeof read.contents === "string" && read.binary !== true
      ? { contents: read.contents, truncated: read.truncated === true, contentHash: read.content_hash ?? null }
      : null;
  }, [path, refreshFile]);
  const contents = file?.contents;
  // A new comment stays on its text while the file changes around it.
  const current = useMemo(() => {
    if (!focus || focus.path !== path) return null;
    if (focus.kind !== "place" || !focus.exact || focus.rendered || typeof contents !== "string") return focus;
    if ((focus.threadAliases?.length ?? 0) > 1) return focus;
    // A discussion is where its own anchor stands, a comment that is not saved yet where its text stands.
    const own = focus.threadAlias ? comments.marks.find(({ thread }) => thread.alias === focus.threadAlias)?.thread.location : null;
    if (focus.threadAlias && !own) return focus;
    const placement = own ? { ...focus.placement, startLine: own.startLine, endLine: own.endLine }
      : movedPlacement(contents, focus.placement, { truncated: file?.truncated === true });
    if (placement.startLine === focus.placement.startLine && placement.endLine === focus.placement.endLine) return focus;
    const block = { ...focus.block, start: placement.startLine, end: placement.endLine };
    return { ...focus, placement, block, blocks: [block], scope: placeScope(focus) };
  }, [comments.marks, contents, file?.truncated, focus, path]);
  // Its place is gone: what was written goes along to the next place that the person picks for a new comment.
  const goneScope = current?.kind === "place" && placeGone(current, contents, port) ? placeScope(current) : null;
  const started = useCallback((scope: string, threadAlias: string) => setFocus((now) =>
    now?.kind === "place" && !now.threadAlias && placeScope(now) === scope ? { ...now, scope, threadAlias, intent: "open" } : now), []);
  const pick = useCallback((next: FileCommentFocus | null) => setFocus(
    goneScope && next?.kind === "place" && next.begun && !next.scope ? { ...next, scope: goneScope } : next), [goneScope]);
  // What is picked opens the column, and the others stay around it.
  useEffect(() => {
    if (current) setColumnOpen(true);
  }, [current]);
  const alias = current && current.kind !== "changes" ? current.threadAlias : undefined;
  const location = alias ? comments.marks.find(mark => mark.thread.alias === alias)?.thread.location : null;
  const detached = detachedListItem(location, file?.content_hash);
  const whole = location?.block === "file" || (current?.kind === "place" && current.block.kind === "file");
  const marginFocus = detached || whole ? null : current;
  const margin = useMemo<FileReaderComments | null>(
    () => (path ? { path, marks: comments.marks, focus: marginFocus, onFocus: pick, onSourceBlock: setSourceBlocked } : null),
    [comments.marks, marginFocus, path, pick],
  );
  // The change log addresses the discussion by alias. A detached thread has
  // a panel at its captured range, without selecting anything in the document.
  const panelFocus = useMemo<Extract<FileCommentFocus, { kind: "place" }> | null>(() => {
    if (detached && location && alias && path) {
      const start = location.placedStartLine;
      const end = location.placedEndLine;
      return {
        kind: "place", path, block: { start, end, kind: "list_item" }, blocks: [], originalOnly: true,
        placement: { startLine: start, endLine: end, block: "list_item", anchor: location.anchor, quote: location.quote },
        threadAlias: alias, threadAliases: [alias], intent: "open",
      };
    }
    if (location?.block === "file" && alias && path) {
      return { ...wholeFilePlace(path, contents ?? ""), intent: "open", threadAlias: alias, threadAliases: [alias] };
    }
    return current?.kind === "place" ? current : null;
  }, [alias, contents, current, detached, location, path]);
  // A thread asked for by alias that is not among the loaded threads (the
  // newest 200) is reported, never silently dropped.
  const missingThread = current?.kind === "thread" && comments.loaded
    && !comments.marks.some((mark) => mark.thread.alias === current.threadAlias)
    ? current.threadAlias
    : null;
  const operator = useOperatorIdentity();
  const unfinished = useUnfinishedComments(port, path, comments.marks, panelFocus ?? current);
  const elsewhere = useWaitingElsewhere(
    inColumn && (columnOpen || alwaysOpenOverview) ? port : null,
    column ? otherPlaces(column.openPaths, path) : [],
  );
  const waiting = useMemo(() => new Set(ownership.unsent.map(({ thread }) => thread.id)), [ownership.unsent]);
  const resolvedFold = useResolvedFold(path ?? "");
  const cards = useMemo(() => (inColumn ? { waiting, notSent: ownership.notSent, resolvedFold, onUnpick: () => setFocus(null) } : null),
    [inColumn, ownership.notSent, resolvedFold, waiting]);
  const panel = panelFocus ? (
    <FileCommentPanel
      focus={panelFocus}
      marks={comments.marks}
      port={port}
      delivery={ownership.ownerDelivery ?? delivery}
      projectId={subjectProjectId}
      contents={file?.contents ?? null}
      contentHash={file?.content_hash}
      truncated={file?.truncated === true}
      sourceBlocked={sourceBlocked}
      readSaved={readSaved}
      operatorName={operator?.name}
      unfinished={unfinished}
      earlier={comments.earlier}
      column={cards}
      onStarted={started}
      onClose={close}
      onFocus={setFocus}
    />
  ) : missingThread ? (
    <aside className="lens-file-comment-panel" aria-label="File comments">
      <header className="lens-file-comment-panel-head">
        <p className="lens-file-comment-panel-lines" role="status">
          {missingThread} is not among this file&apos;s loaded comments.
        </p>
        <IconButton aria-label="Close comments" title="Close comments" variant="ghost" onClick={close}>
          <X aria-hidden="true" />
        </IconButton>
      </header>
    </aside>
  ) : current?.kind === "changes" ? (
    <FileChangeLog
      path={current.path}
      port={port}
      focusAlias={current.changeAlias}
      contentHash={file?.content_hash}
      marks={comments.marks}
      onClose={close}
      onOpenThread={(threadAlias) => setFocus({ kind: "thread", path: current.path, threadAlias })}
    />
  ) : path && (alwaysOpenOverview || overviewOpenPath === path || (inColumn && columnOpen)) ? (
    <FileNotesRail key={path} marks={comments.marks} operatorName={operator?.name} unfinished={unfinished} column={cards}
      earlier={comments.earlier && <EarlierFileComments path={path} port={port} marks={comments.marks} earlier={comments.earlier} />} onUnfinished={(next) => {
      setOverviewOpenPath(null);
      setFocus(next);
    }} onClose={close} onSelect={threadAlias => {
      setOverviewOpenPath(null);
      setFocus({ kind: "thread", path, threadAlias });
    }} />
  ) : null;
  const panelOpen = Boolean(panel);
  const canTogglePanel = Boolean(path);
  const togglePanel = useCallback(() => {
    if (!path) return;
    if (panelOpen || current) return close();
    if (inColumn) return setColumnOpen(true);
    if (comments.marks.length > 0) {
      const first = comments.marks[0];
      setOverviewOpenPath(null);
      setFocus({
        kind: "thread",
        path,
        threadAlias: first.thread.alias,
      });
      return;
    }
    setFocus(null);
    setOverviewOpenPath(path);
  }, [close, comments.marks, current, inColumn, panelOpen, path]);
  const ownerControl = ownershipSupported ? (
    <FileOwnerChip
      ownership={ownership.ownership}
      targets={delivery?.targets ?? []}
      pmLinkId={delivery?.projectManagerLinkId ?? null}
      hasDrafts={ownership.unsent.length > 0}
      allowHandleOnly={allowHandleOnlyOwnerResolution}
      autoPickReason={ownership.autoPickReason}
      loading={ownership.loading}
      saving={ownership.saving}
      error={ownership.error}
      open={ownerPickerOpen}
      onOpenChange={setOwnerPickerOpen}
      onSelectOwner={(next) => void ownership.setOwner(next)}
    />
  ) : null;
  const ownershipBar = ownershipSupported ? (
    <FileOwnershipBar
      ownership={ownership.ownership}
      ownerTarget={ownership.ownerTarget}
      pmTarget={ownership.pmTarget}
      targets={delivery?.targets ?? []}
      pmLinkId={delivery?.projectManagerLinkId ?? null}
      allowHandleOnlyOwnerResolution={allowHandleOnlyOwnerResolution}
      autoPickReason={ownership.autoPickReason}
      saving={ownership.saving}
      unsentCount={ownership.unsent.length}
      unsentTo={ownership.unsentTo}
      lastSend={ownership.lastSend}
      sending={ownership.sending}
      sendError={ownership.sendError}
      ownerError={ownership.error}
      canSend={Boolean(port && canSend(port) && delivery)}
      onSend={() => void ownership.sendWaiting()}
      onSaveLocalForHuman={ownership.saveLocalForHuman}
      onAssignPm={() => void ownership.assignPm()}
      onOpenOwnerPicker={() => setOwnerPickerOpen(true)}
      onSelectOwner={(next) => void ownership.setOwner(next)}
    />
  ) : null;
  return {
    margin,
    // What is typed in it stays when the panel, the file or the pane goes.
    panel: panel ? <CommentPanelStateProvider kept>{panel}</CommentPanelStateProvider> : null,
    panelOpen,
    commentCount: comments.marks.length,
    canTogglePanel,
    togglePanel,
    close,
    waitingElsewhere: column ? <WaitingElsewhere files={elsewhere} onOpen={column.onOpenFile} /> : null,
    ownerControl,
    ownerPickerOpen,
    ownershipBar,
    standaloneAgent,
    projectFileOwner,
  };
}
