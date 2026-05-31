import { useMemo, useState } from "react";
import { ChevronRight, Folder, MessageSquarePlus } from "lucide-react";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import { PretextText } from "@/ui/components/PretextText";
import type { ProjectMeta, SessionMeta } from "@/ports";
import { projectAccentStyle, projectIconForValue } from "../projectRailData";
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
  onOpenSession: (id: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const tree = useMemo(() => buildSessionTree(sessions), [sessions]);
  const ProjectIcon = projectIconForValue(project.icon);
  const accentStyle = projectAccentStyle(project);

  return (
    <div className="flex flex-col">
      <div className="lens-rail-label group/project grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-1 rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="grid min-w-0 grid-cols-[1rem_minmax(0,1fr)] items-center gap-1 text-left"
        >
          <ChevronRight
            className={`size-3.5 transition-transform ${open ? "rotate-90" : ""}`}
          />
          <span className="flex min-w-0 items-center gap-1.5">
            <ProjectIcon className="size-3.5 shrink-0" style={accentStyle} />
            <PretextText className="min-w-0 flex-1 overflow-hidden">
              {project.name}
            </PretextText>
          </span>
        </button>
        <ProjectOverflowMenu onAddFolder={() => onAddProjectFolder(project)} />
        <button
          type="button"
          title="New chat in project"
          aria-label={`New chat in ${project.name}`}
          className="flex size-5 items-center justify-center rounded opacity-0 hover:bg-background/80 group-hover/project:opacity-100 focus:opacity-100"
          onClick={() => onNewChatInProject(project)}
        >
          <MessageSquarePlus className="size-3.5" />
        </button>
      </div>
      {open && (
        <div className="ml-4 flex flex-col gap-0.5 border-l border-border/50 py-0.5 pl-2">
          {sessions.length === 0 ? (
            <button
              type="button"
              className="lens-rail-meta flex items-center gap-2 rounded px-2 py-1 text-left text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={() => onNewChatInProject(project)}
            >
              <MessageSquarePlus className="size-3.5" />
              <span>New chat</span>
            </button>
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
    <div className="flex flex-col">
      <button
        onClick={() => setOpen((v) => !v)}
        className="lens-rail-label flex items-center gap-1 rounded-md px-2 py-1 hover:bg-accent"
      >
        <ChevronRight
          className={`size-3.5 text-muted-foreground transition-transform ${
            open ? "rotate-90" : ""
          }`}
        />
        {providerKey ? (
          <ProviderLogo
            providerKey={providerKey}
            size={14}
            className="text-muted-foreground"
          />
        ) : (
          <Folder className="size-3.5 text-muted-foreground" />
        )}
        <PretextText className="min-w-0 flex-1 overflow-hidden text-left">
          {group.name}
        </PretextText>
      </button>
      {open && (
        <div className="ml-4 flex flex-col gap-0.5 border-l border-border/50 pl-2 py-0.5">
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
            <button
              onClick={() => setExpanded(true)}
              className="lens-rail-section px-2 py-1 text-left text-muted-foreground hover:text-foreground"
            >
              Show more ({hidden})
            </button>
          )}
        </div>
      )}
    </div>
  );
}
