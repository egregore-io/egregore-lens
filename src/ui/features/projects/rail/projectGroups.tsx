import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { useMemo, useState } from "react";
import { ChevronRight, Folder, MessageSquarePlus } from "lucide-react";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import { PretextText } from "@/ui/components/PretextText";
import { Button, IconButton } from "@/ui/design/primitives";
import type { ProjectMeta, SessionMeta } from "@/ports";
import { projectAccentStyle } from "../projectRailData";
import {
  buildSessionTree,
  type SessionGroup as SessionGroupData,
} from "../projectRailUtils";
import { ProjectOverflowMenu } from "./sectionChrome";
import { SessionTreeList } from "./sessionTree";

export function ProjectGroup({
  project,
  sessions,
  projectNameById,
  projectOptions,
  shouldHighlightSession,
  isPinned,
  onTogglePin,
  onRenameSession,
  onAddSessionToProject,
  onMoveSessionToProject,
  onRemoveSessionFromProject,
  onGenerateSessionName,
  onAddProjectFolder,
  onNewChatInProject,
  generatingNameIds,
  onArchiveSession,
  onDeleteSession,
  deletingSessionIds,
  activeAncestorIds,
  onOpenProjectDashboard,
  onOpenSession,
}: {
  project: ProjectMeta;
  sessions: SessionMeta[];
  projectNameById: Map<string, string>;
  projectOptions: ProjectMeta[];
  shouldHighlightSession: (session: SessionMeta) => boolean;
  isPinned: (id: string) => boolean;
  onTogglePin: (id: string) => void;
  onRenameSession: (session: SessionMeta) => void;
  onAddSessionToProject: (session: SessionMeta) => void;
  onMoveSessionToProject: (session: SessionMeta, project: ProjectMeta) => void;
  onRemoveSessionFromProject: (session: SessionMeta) => void;
  onGenerateSessionName: (session: SessionMeta) => void;
  onAddProjectFolder: (project: ProjectMeta) => void;
  onNewChatInProject: (project: ProjectMeta) => void;
  generatingNameIds: Set<string>;
  onArchiveSession?: (session: SessionMeta) => void;
  onDeleteSession?: (session: SessionMeta) => void;
  deletingSessionIds: Set<string>;
  activeAncestorIds: Set<string>;
  onOpenProjectDashboard: (projectId: string, row?: HTMLElement) => void;
  onOpenSession: (id: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const tree = useMemo(() => buildSessionTree(sessions), [sessions]);
  const accentStyle = projectAccentStyle(project);

  // Rail wire 2a project row: chevron · glowing project-color dot · name ·
  // session count — the folder glyph is gone; color carries project
  // identity (the wire's rule).
  return (
    <div className="u-stack">
      <div className="lens-rail-label lens-rail-project-header lens-rail-muted">
        {/* Two controls on one row: the triangle expands/collapses, the
            project itself opens its dashboard in the centre. */}
        <div className="lens-rail-project-toggle">
          {egregoreChatEnabled && <button
            type="button"
            className="lens-rail-project-expander"
            aria-expanded={open}
            aria-label={`${open ? "Collapse" : "Expand"} ${project.name}`}
            onClick={() => setOpen((v) => !v)}
          >
            <span
              aria-hidden="true"
              className="lens-rail-project-tri u-shrink-0"
            >
              {open ? "\u25be" : "\u25b8"}
            </span>
          </button>}
          <button
            type="button"
            className="lens-rail-project-open"
            title="Open Control Center"
            onClick={(event) => onOpenProjectDashboard(project.id, event.currentTarget)}
          >
            <span
              aria-hidden="true"
              className="lens-rail-project-dot u-shrink-0"
              style={accentStyle}
            />
            <PretextText className="lens-rail-clip u-min-w-0 u-flex-1">
              {project.name}
            </PretextText>
            {egregoreChatEnabled && <span className="lens-rail-project-count">{sessions.length}</span>}
          </button>
        </div>
        <ProjectOverflowMenu onAddFolder={() => onAddProjectFolder(project)} />
        {egregoreChatEnabled && <IconButton
          variant="ghost"
          size="icon-xs"
          title="New chat in project"
          aria-label={`New chat in ${project.name}`}
          className="lens-rail-project-action"
          onClick={() => onNewChatInProject(project)}
        >
          <MessageSquarePlus className="lens-rail-icon-sm" />
        </IconButton>}
      </div>
      {egregoreChatEnabled && open && (
        <div className="lens-rail-children lens-rail-flat-rows">
          {sessions.length === 0 ? (
            <span className="lens-rail-meta lens-rail-inline-item lens-rail-no-chats lens-rail-muted">
              No chats
            </span>
          ) : (
            <SessionTreeList
              nodes={tree}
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
            />
          )}
        </div>
      )}
    </div>
  );
}

export function SessionGroup({
  group,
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
}: {
  group: SessionGroupData;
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
}) {
  const [open, setOpen] = useState(true);
  const SHOW_LIMIT = 4;
  const [expanded, setExpanded] = useState(false);
  const visible = expanded
    ? group.sessions
    : group.sessions.slice(0, SHOW_LIMIT);
  const hidden = group.sessions.length - visible.length;
  const tree = useMemo(() => buildSessionTree(visible), [visible]);
  const providerKey = group.sessions[0]?.provider ?? "";

  return (
    <div className="u-stack">
      <Button
        variant="ghost"
        size="xs"
        onClick={() => setOpen((v) => !v)}
        className="lens-rail-label lens-rail-session-group-toggle"
      >
        <ChevronRight
          className="lens-rail-icon-sm lens-rail-caret lens-rail-muted"
          data-open={open ? "true" : "false"}
        />
        {providerKey ? (
          <ProviderLogo
            providerKey={providerKey}
            size={14}
            className="lens-rail-muted"
          />
        ) : (
          <Folder className="lens-rail-icon-sm lens-rail-muted" />
        )}
        <PretextText className="lens-rail-group-name u-min-w-0 u-flex-1">
          {group.name}
        </PretextText>
      </Button>
      {open && (
        <div className="lens-rail-children lens-rail-branch">
          <SessionTreeList
            nodes={tree}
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
          />
          {hidden > 0 && (
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setExpanded(true)}
              className="lens-rail-section lens-rail-show-more lens-rail-muted"
            >
              Show more ({hidden})
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
