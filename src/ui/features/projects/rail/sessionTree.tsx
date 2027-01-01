import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { Rings } from "@/ui/design/motion/Rings";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  Button,
  IconButton,
  Spinner,
} from "@/ui/design/primitives";
import {
  Archive,
  ArchiveRestore,
  Check,
  FolderMinus,
  FolderPlus,
  GitBranch,
  Keyboard,
  Link2,
  Pencil,
  Pin,
  PinOff,
  Sparkles,
  Trash2,
} from "lucide-react";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import { PretextText } from "@/ui/components/PretextText";
import type { ProjectMeta, SessionMeta } from "@/ports";
import { useChatPort } from "@/stores/session/sessions";
import {
  useSessionAgentLanes,
  type AgentLaneEntry,
} from "@/stores/session/agentLanes";
import { useLayoutPort } from "@/stores/workbench/layout";
import { useProjectCodingSession } from "@/ui/features/projects/codingModeState";
import { projectAccentStyle, projectIconForValue } from "../projectRailData";
import { useSessionProjectLinks } from "./projectLinkIndex";
import {
  formatRelative,
  isPrimaryContinuationSession,
  prettyProvider,
  type SessionTreeNode,
} from "../projectRailUtils";

export function SessionTreeList({
  nodes,
  connected = false,
  comfortable = false,
  isPinned,
  onTogglePin,
  onRenameSession,
  projectNameById,
  projectOptions,
  shouldHighlightSession,
  onAddSessionToProject,
  onMoveSessionToProject,
  onRemoveSessionFromProject,
  onGenerateSessionName,
  generatingNameIds,
  onArchiveSession,
  onDeleteSession,
  deletingSessionIds,
  activeAncestorIds,
  onOpenSession,
  sourceMarkerBySessionId,
}: {
  nodes: SessionTreeNode[];
  connected?: boolean;
  comfortable?: boolean;
  isPinned: (id: string) => boolean;
  onTogglePin: (id: string) => void;
  onRenameSession: (session: SessionMeta) => void;
  projectNameById: Map<string, string>;
  projectOptions: ProjectMeta[];
  shouldHighlightSession: (session: SessionMeta) => boolean;
  onAddSessionToProject: (session: SessionMeta) => void;
  onMoveSessionToProject: (session: SessionMeta, project: ProjectMeta) => void;
  onRemoveSessionFromProject: (session: SessionMeta) => void;
  onGenerateSessionName: (session: SessionMeta) => void;
  generatingNameIds: Set<string>;
  onArchiveSession?: (session: SessionMeta) => void;
  onDeleteSession?: (session: SessionMeta) => void;
  deletingSessionIds: Set<string>;
  activeAncestorIds: Set<string>;
  onOpenSession: (id: string) => void;
  sourceMarkerBySessionId?: ReadonlyMap<string, string>;
}) {
  const hasActiveListPath = nodes.some(
    (node) =>
      activeAncestorIds.has(node.session.id) ||
      Boolean(node.session.is_current),
  );

  return (
    <div className="u-relative u-min-w-0">
      {connected && (
        <span
          className="lens-rail-tree-line"
          data-active={hasActiveListPath ? "true" : "false"}
        />
      )}
      {nodes.map((node) => {
        const isActiveBranchPath =
          activeAncestorIds.has(node.session.id) ||
          Boolean(node.session.is_current);
        return (
          <div key={node.session.id} className="u-relative u-min-w-0">
            {connected && (
              <>
                <svg
                  aria-hidden="true"
                  className="lens-rail-tree-curve"
                  data-active={isActiveBranchPath ? "true" : "false"}
                  viewBox="0 0 40 32"
                  fill="none"
                >
                  <path
                    d="M0 8 C0 13 5 16 12 16 H36"
                    stroke="currentColor"
                    strokeLinecap="round"
                    strokeWidth="1"
                    vectorEffect="non-scaling-stroke"
                  />
                </svg>
                <span
                  className="lens-rail-tree-dot"
                  data-active={isActiveBranchPath ? "true" : "false"}
                />
              </>
            )}
            <SessionTreeItem
              node={node}
              comfortable={comfortable}
              isPinned={isPinned}
              onTogglePin={onTogglePin}
              onRenameSession={onRenameSession}
              projectNameById={projectNameById}
              projectOptions={projectOptions}
              shouldHighlightSession={shouldHighlightSession}
              onAddSessionToProject={onAddSessionToProject}
              onMoveSessionToProject={onMoveSessionToProject}
              onRemoveSessionFromProject={onRemoveSessionFromProject}
              onGenerateSessionName={onGenerateSessionName}
              generatingNameIds={generatingNameIds}
              onArchiveSession={onArchiveSession}
              onDeleteSession={onDeleteSession}
              deletingSessionIds={deletingSessionIds}
              activeAncestorIds={activeAncestorIds}
              onOpenSession={onOpenSession}
              sourceMarkerBySessionId={sourceMarkerBySessionId}
            />
          </div>
        );
      })}
    </div>
  );
}

// ---- Design C: live agent-lane rows under a session ----------------------
//
// Fed by the `session.agent.lane.*` bus facts (agentLanes store) — every
// session that has emitted lane facts this app run shows its lanes with live
// status. Clicking a non-main lane opens an agent chat surface bound to
// (sessionId, agentId); the main lane opens the session itself.
function laneOrder(a: AgentLaneEntry, b: AgentLaneEntry): number {
  if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
  return a.agentId.localeCompare(b.agentId);
}

export function SessionLaneList({
  sessionId,
  onOpenSession,
}: {
  sessionId: string;
  onOpenSession: (id: string) => void;
}) {
  const lanes = useSessionAgentLanes(sessionId);
  const layout = useLayoutPort();
  const entries = useMemo(
    () => Object.values(lanes).sort(laneOrder),
    [lanes],
  );
  const openLane = useCallback(
    (lane: AgentLaneEntry) => {
      if (lane.isMain) {
        onOpenSession(sessionId);
        return;
      }
      const existing = Object.values(layout.state.surfaces).find(
        (surface) =>
          surface.kind === "auxiliary" &&
          surface.sessionId === sessionId &&
          surface.params?.agentId === lane.agentId,
      );
      if (existing) {
        layout.focusSurface(existing.id);
        return;
      }
      layout.openSurface({
        kind: "auxiliary",
        title: lane.agentId,
        placement: "split",
        regionAffinity: "right",
        sessionId,
        params: { sessionId, agentId: lane.agentId },
      });
    },
    [layout, onOpenSession, sessionId],
  );
  if (entries.length === 0) return null;
  return (
    <div className="lens-rail-subtree lens-rail-lanes u-stack u-relative">
      {entries.map((lane) => (
        <button
          key={
            lane.status === "running"
              ? `${lane.agentId}:${lane.updatedAt}`
              : lane.agentId
          }
          type="button"
          className="lens-rail-lane u-row u-gap-2 u-min-w-0"
          data-status={lane.status}
          onClick={() => openLane(lane)}
          title={
            lane.isMain
              ? "Open session"
              : `Open ${lane.agentId} lane (${lane.role})`
          }
        >
          <span className="lens-rail-lane-dot" data-status={lane.status} />
          <span className="lens-rail-lane-name u-truncate">
            {lane.agentId}
          </span>
          <span className="lens-rail-lane-status" data-status={lane.status}>
            {lane.status}
          </span>
        </button>
      ))}
    </div>
  );
}

function SessionTreeItem({
  node,
  comfortable = false,
  isPinned,
  onTogglePin,
  onRenameSession,
  projectNameById,
  projectOptions,
  shouldHighlightSession,
  onAddSessionToProject,
  onMoveSessionToProject,
  onRemoveSessionFromProject,
  onGenerateSessionName,
  generatingNameIds,
  onArchiveSession,
  onDeleteSession,
  deletingSessionIds,
  activeAncestorIds,
  onOpenSession,
  sourceMarkerBySessionId,
}: {
  node: SessionTreeNode;
  comfortable?: boolean;
  isPinned: (id: string) => boolean;
  onTogglePin: (id: string) => void;
  onRenameSession: (session: SessionMeta) => void;
  projectNameById: Map<string, string>;
  projectOptions: ProjectMeta[];
  shouldHighlightSession: (session: SessionMeta) => boolean;
  onAddSessionToProject: (session: SessionMeta) => void;
  onMoveSessionToProject: (session: SessionMeta, project: ProjectMeta) => void;
  onRemoveSessionFromProject: (session: SessionMeta) => void;
  onGenerateSessionName: (session: SessionMeta) => void;
  generatingNameIds: Set<string>;
  onArchiveSession?: (session: SessionMeta) => void;
  onDeleteSession?: (session: SessionMeta) => void;
  deletingSessionIds: Set<string>;
  activeAncestorIds: Set<string>;
  onOpenSession: (id: string) => void;
  sourceMarkerBySessionId?: ReadonlyMap<string, string>;
}) {
  const [open, setOpen] = useState(false);
  const { session, children } = node;
  const forkChildren = useMemo(
    () =>
      children.filter(
        (child) =>
          !isPrimaryContinuationSession(child.session),
      ),
    [children],
  );
  const hasForkChildren = forkChildren.length > 0;
  const hasActiveDescendant = activeAncestorIds.has(session.id);
  const openSession = useCallback(() => {
    onOpenSession(session.id);
  }, [onOpenSession, session.id]);

  return (
    <div className="u-stack">
      <div className="u-min-w-0">
        <SessionRow
          session={session}
          comfortable={comfortable}
          pinned={isPinned(session.id)}
          highlightActive={shouldHighlightSession(session)}
          projectName={
            session.project_id
              ? projectNameById.get(session.project_id)
              : undefined
          }
          branchCount={forkChildren.length}
          branchesOpen={open}
          hasActiveBranch={hasActiveDescendant && hasForkChildren}
          onToggleBranches={
            hasForkChildren ? () => setOpen((v) => !v) : undefined
          }
          onTogglePin={() => onTogglePin(session.id)}
          onRename={() => onRenameSession(session)}
          projectOptions={projectOptions}
          onAddToProject={() => onAddSessionToProject(session)}
          onMoveToProject={(project) =>
            onMoveSessionToProject(session, project)
          }
          onRemoveFromProject={
            session.project_id
              ? () => onRemoveSessionFromProject(session)
              : undefined
          }
          onGenerateName={() => onGenerateSessionName(session)}
          generatingName={generatingNameIds.has(session.id)}
          onArchive={
            onArchiveSession ? () => onArchiveSession(session) : undefined
          }
          onDelete={
            onDeleteSession ? () => onDeleteSession(session) : undefined
          }
          deleting={deletingSessionIds.has(session.id)}
          onOpen={openSession}
          sourceMarker={sourceMarkerBySessionId?.get(session.id)}
        />
      </div>
      <SessionLaneList sessionId={session.id} onOpenSession={onOpenSession} />
      {hasForkChildren && open && (
        <div className="lens-rail-subtree u-stack u-relative">
          <SessionTreeList
            nodes={forkChildren}
            connected
            comfortable={comfortable}
            isPinned={isPinned}
            onTogglePin={onTogglePin}
            onRenameSession={onRenameSession}
            projectNameById={projectNameById}
            projectOptions={projectOptions}
            shouldHighlightSession={shouldHighlightSession}
            onAddSessionToProject={onAddSessionToProject}
            onMoveSessionToProject={onMoveSessionToProject}
            onRemoveSessionFromProject={onRemoveSessionFromProject}
            onGenerateSessionName={onGenerateSessionName}
            generatingNameIds={generatingNameIds}
            onArchiveSession={onArchiveSession}
            onDeleteSession={onDeleteSession}
            deletingSessionIds={deletingSessionIds}
            activeAncestorIds={activeAncestorIds}
            onOpenSession={onOpenSession}
            sourceMarkerBySessionId={sourceMarkerBySessionId}
          />
        </div>
      )}
    </div>
  );
}

export function SessionRow({
  session,
  pinned = false,
  running = false,
  deleting = false,
  generatingName = false,
  highlightActive = true,
  comfortable = false,
  projectName,
  sourceMarker,
  branchCount = 0,
  branchesOpen = false,
  hasActiveBranch = false,
  onOpen,
  onTogglePin,
  onToggleBranches,
  onRename,
  projectOptions = [],
  onAddToProject,
  onMoveToProject,
  onRemoveFromProject,
  onGenerateName,
  onArchive,
  onRestore,
  onDelete,
}: {
  session: SessionMeta;
  pinned?: boolean;
  running?: boolean;
  deleting?: boolean;
  generatingName?: boolean;
  highlightActive?: boolean;
  comfortable?: boolean;
  projectName?: string;
  sourceMarker?: string;
  branchCount?: number;
  branchesOpen?: boolean;
  hasActiveBranch?: boolean;
  onOpen: () => void;
  onTogglePin?: () => void;
  onToggleBranches?: () => void;
  onRename?: () => void;
  projectOptions?: ProjectMeta[];
  onAddToProject?: () => void;
  onMoveToProject?: (project: ProjectMeta) => void;
  onRemoveFromProject?: () => void;
  onGenerateName?: () => void;
  onArchive?: () => void;
  onRestore?: () => void;
  onDelete?: () => void;
}) {
  const isRunning = running || Boolean(session.is_running);
  const inCodingMode = useProjectCodingSession(session.id);
  const { sessionId: activeSessionId } = useChatPort();
  const isActive =
    highlightActive && (activeSessionId === session.id || session.is_current);
  const providerLabel = session.provider
    ? prettyProvider(session.provider)
    : "unknown provider";
  const [menuResetKey, setMenuResetKey] = useState(0);
  const hoverCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearDelayedClose = useCallback(() => {
    if (hoverCloseTimer.current !== null) {
      clearTimeout(hoverCloseTimer.current);
      hoverCloseTimer.current = null;
    }
  }, []);
  const closeMenu = useCallback(() => {
    clearDelayedClose();
    setMenuResetKey((key) => key + 1);
  }, [clearDelayedClose]);
  const scheduleDelayedClose = useCallback(() => {
    clearDelayedClose();
    hoverCloseTimer.current = setTimeout(() => {
      hoverCloseTimer.current = null;
      closeMenu();
    }, 1000);
  }, [clearDelayedClose, closeMenu]);
  const runMenuAction = useCallback(
    (action?: () => void) => {
      if (!action) return;
      flushSync(closeMenu);
      action();
    },
    [closeMenu],
  );
  const projectMenuProjects = useMemo(
    () =>
      [...projectOptions].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
      ),
    [projectOptions],
  );
  useEffect(() => clearDelayedClose, [clearDelayedClose]);
  // T-33 (B-058, C-026): a second project membership that neither moves nor
  // copies the session; independent of Move to project.
  const projectLinks = useSessionProjectLinks();
  const linkTargets = projectLinks
    ? [...projectLinks.projects]
        .filter((project) => project.id !== session.project_id && project.status !== "archived")
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
    : [];
  const currentLinkProject =
    projectLinks?.currentProjectId && projectLinks.currentProjectId !== session.project_id
      ? linkTargets.find((project) => project.id === projectLinks.currentProjectId) ?? null
      : null;
  const toggleProjectLink = (project: ProjectMeta) => {
    if (!projectLinks) return;
    const { index } = projectLinks;
    void (index.isSessionLinked(project.id, session.id)
      ? index.unlinkSession(project.id, session.id)
      : index.linkSession(project.id, session));
  };

  return (
    <ContextMenu
      key={menuResetKey}
      onOpenChange={() => {
        clearDelayedClose();
      }}
    >
      <ContextMenuTrigger asChild>
        <div
          className={`lens-rail-label lens-rail-session-row${
            isActive ? "" : " lens-rail-muted"
          }`}
          data-rail-active={isActive ? "true" : "false"}
          data-comfortable={comfortable ? "true" : "false"}
        >
          <div className="lens-rail-cell-icon u-center" aria-hidden="true" />
          <Button
            variant="ghost"
            size="xs"
            onClick={onOpen}
            title={`${session.title} · ${providerLabel}`}
            className="lens-rail-session-open"
          >
            {/* Rail redesign 2a: runtime state is a DOT (accent pulse when
                running, quiet ring when idle); the provider marker moved to
                a mini logo on the row's right (Operator). */}
            <span
              aria-hidden="true"
              className="lens-rail-state-dot u-shrink-0"
              data-running={isRunning ? "true" : "false"}
            ><Rings when={isRunning ? "runs" : "rests"} of={session.id} /></span>
            <span className="u-stack u-flex-1">
              <PretextText
                className={`lens-rail-session-title${
                  comfortable ? " lens-rail-session-title-comfortable" : ""
                }`}
              >
                {session.title}
              </PretextText>
              {comfortable && (
                <span className="lens-rail-tiny lens-rail-plain lens-rail-muted u-truncate">
                  {providerLabel} · {formatRelative(session.updated_at)}
                </span>
              )}
            </span>
          </Button>
          <div className="lens-rail-row-meta u-row u-relative u-gap-1">
            {pinned ? (
              <span
                className="lens-rail-pin-mark u-center"
                title="Pinned session"
                aria-label="Pinned"
              >
                <Pin className="lens-rail-icon-xs" aria-hidden="true" />
              </span>
            ) : null}
            {inCodingMode ? (
              <span
                className="lens-rail-coding-badge u-center"
                title="Coding Mode active for this session"
              >
                <Keyboard className="lens-rail-icon-xs" />
              </span>
            ) : null}
            {onToggleBranches && branchCount > 0 && (
              <IconButton
                variant="ghost"
                size="icon-xs"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleBranches();
                }}
                title={branchesOpen ? "Hide forks" : "View forks"}
                aria-label={branchesOpen ? "Hide forks" : "View forks"}
                className={`lens-rail-row-action u-shrink-0 ${
                  branchesOpen || hasActiveBranch
                    ? "lens-rail-row-action-active"
                    : "lens-rail-muted"
                }`}
              >
                <GitBranch className="lens-rail-icon-xs" />
              </IconButton>
            )}
            {generatingName ? (
              <Spinner size="sm" className="lens-rail-icon-xs lens-projects-spin lens-rail-running" />
            ) : (
              <>
                {sourceMarker && (sourceMarker === "N" || egregoreChatEnabled) ? (
                  <span
                    className="lens-rail-source-marker u-center"
                    title={sourceMarker === "N" ? "Nexus session" : "Egregore session"}
                    aria-label={sourceMarker === "N" ? "Nexus session" : "Egregore session"}
                  >
                    {sourceMarker}
                  </span>
                ) : null}
                {session.provider ? (
                  <ProviderLogo
                    providerKey={session.provider}
                    size={12}
                    className="lens-rail-provider-mini u-shrink-0"
                  />
                ) : null}
                <span
                  className={`lens-rail-meta lens-rail-row-time u-truncate ${
                    isRunning ? "lens-rail-running" : "lens-rail-muted"
                  }`}
                  data-hidden={deleting ? "true" : "false"}
                >
                  {isRunning ? "running" : formatRelative(session.updated_at)}
                </span>
              </>
            )}
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        onPointerEnter={clearDelayedClose}
        onPointerLeave={scheduleDelayedClose}
      >
        {onToggleBranches && branchCount > 0 && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onToggleBranches);
            }}
          >
            <GitBranch className="lens-rail-icon" />
            {branchesOpen ? "Hide forks" : "View forks"}
          </ContextMenuItem>
        )}
        {onToggleBranches && branchCount > 0 && <ContextMenuSeparator />}
        {onTogglePin && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onTogglePin);
            }}
          >
            {pinned ? (
              <PinOff className="lens-rail-icon" />
            ) : (
              <Pin className="lens-rail-icon" />
            )}
            {pinned ? "Unpin" : "Pin"}
          </ContextMenuItem>
        )}
        {onRename && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onRename);
            }}
          >
            <Pencil className="lens-rail-icon" />
            Rename
          </ContextMenuItem>
        )}
        {(onAddToProject || onMoveToProject) &&
          projectMenuProjects.length === 0 && (
            <ContextMenuItem
              onSelect={(event) => {
                event.preventDefault();
                runMenuAction(onAddToProject);
              }}
            >
              <FolderPlus className="lens-rail-icon" />
              {projectName ? "Move to project" : "Add to project"}
            </ContextMenuItem>
          )}
        {(onAddToProject || onMoveToProject) &&
          projectMenuProjects.length > 0 && (
            <ContextMenuSub>
              <ContextMenuSubTrigger className="u-gap-2">
                <FolderPlus className="lens-rail-icon" />
                {projectName ? "Move to project" : "Add to project"}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent
                className="lens-rail-project-submenu"
                onPointerEnter={clearDelayedClose}
                onPointerLeave={scheduleDelayedClose}
              >
                {projectMenuProjects.map((project) => (
                  <ContextMenuItem
                    key={project.id}
                    disabled={project.id === session.project_id}
                    onSelect={(event) => {
                      event.preventDefault();
                      runMenuAction(() => onMoveToProject?.(project));
                    }}
                  >
                    {(() => {
                      const ProjectIcon = projectIconForValue(project.icon);
                      return (
                        <ProjectIcon
                          className="lens-rail-icon"
                          style={projectAccentStyle(project)}
                        />
                      );
                    })()}
                    <PretextText className="lens-rail-project-option">
                      {project.name}
                    </PretextText>
                  </ContextMenuItem>
                ))}
                {onAddToProject && (
                  <>
                    <ContextMenuSeparator />
                    <ContextMenuItem
                      onSelect={(event) => {
                        event.preventDefault();
                        runMenuAction(onAddToProject);
                      }}
                    >
                      <FolderPlus className="lens-rail-icon" />
                      New project...
                    </ContextMenuItem>
                  </>
                )}
              </ContextMenuSubContent>
            </ContextMenuSub>
          )}
        {currentLinkProject && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(() => toggleProjectLink(currentLinkProject));
            }}
          >
            <Link2 className="lens-rail-icon" />
            {projectLinks?.index.isSessionLinked(currentLinkProject.id, session.id)
              ? "Unlink from this project"
              : "Link to this project"}
          </ContextMenuItem>
        )}
        {linkTargets.length > 0 && (
          <ContextMenuSub>
            <ContextMenuSubTrigger className="u-gap-2">
              <Link2 className="lens-rail-icon" />
              Link to project
            </ContextMenuSubTrigger>
            <ContextMenuSubContent
              className="lens-rail-project-submenu"
              onPointerEnter={clearDelayedClose}
              onPointerLeave={scheduleDelayedClose}
            >
              {linkTargets.map((project) => {
                const linked = projectLinks?.index.isSessionLinked(project.id, session.id) ?? false;
                const ProjectIcon = projectIconForValue(project.icon);
                return (
                  <ContextMenuItem
                    key={project.id}
                    aria-checked={linked}
                    role="menuitemcheckbox"
                    onSelect={(event) => {
                      event.preventDefault();
                      runMenuAction(() => toggleProjectLink(project));
                    }}
                  >
                    <ProjectIcon className="lens-rail-icon" style={projectAccentStyle(project)} />
                    <PretextText className="lens-rail-project-option">{project.name}</PretextText>
                    {linked ? <Check className="lens-rail-icon" aria-hidden="true" /> : null}
                  </ContextMenuItem>
                );
              })}
            </ContextMenuSubContent>
          </ContextMenuSub>
        )}
        {session.project_id && onRemoveFromProject && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onRemoveFromProject);
            }}
          >
            <FolderMinus className="lens-rail-icon" />
            Remove from project
          </ContextMenuItem>
        )}
        {onGenerateName && (
          <ContextMenuItem
            disabled={generatingName}
            onSelect={(event) => {
              event.preventDefault();
              if (!generatingName) runMenuAction(onGenerateName);
            }}
          >
            <Sparkles className="lens-rail-icon" />
            Generate name
          </ContextMenuItem>
        )}
        {onArchive && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onArchive);
            }}
          >
            <Archive className="lens-rail-icon" />
            Archive
          </ContextMenuItem>
        )}
        {onRestore && (
          <ContextMenuItem
            onSelect={(event) => {
              event.preventDefault();
              runMenuAction(onRestore);
            }}
          >
            <ArchiveRestore className="lens-rail-icon" />
            Restore
          </ContextMenuItem>
        )}
        {(onRename ||
          onAddToProject ||
          onRemoveFromProject ||
          onGenerateName ||
          onArchive ||
          onRestore) &&
          onDelete && <ContextMenuSeparator />}
        {onDelete && (
          <ContextMenuItem
            variant="destructive"
            disabled={deleting}
            onSelect={(event) => {
              event.preventDefault();
              if (!deleting) runMenuAction(onDelete);
            }}
          >
            {deleting ? (
              <Spinner className="lens-rail-icon lens-projects-spin" />
            ) : (
              <Trash2 className="lens-rail-icon" />
            )}
            Delete
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
