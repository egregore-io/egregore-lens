import { useCallback, useEffect, useState } from "react";
import { ChevronDown, Layers } from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/ui/design/primitives";
import { useChatPort } from "@/stores/session/sessions";
import { useSessionArchivePort } from "@/stores/session/sessionArchive";
import { surfaceUserActionError } from "@/stores/userActions";
import type { ProjectMeta } from "@/ports";

// ProjectScopeBar — quiet bottom row inside the composer shell.
// Lets the user scope the current chat (draft or existing session) to a project.
//
// Draft: calls chat.newChat({ projectId }) to update the pending project ref so
//        the next send creates the session under that project.
// Existing session: calls archivePort.setSessionProject() directly.
//
// NOTE: For existing sessions, setSessionProject() is the full capability and
// is wired here. No backend gap — the command exists and is exercised.

export function ProjectScopeBar() {
  const chat = useChatPort();
  const archivePort = useSessionArchivePort();

  const sessionId = chat.activeSessionMeta?.id ?? null;
  const currentProjectId = chat.activeSessionMeta?.project_id ?? null;

  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const [pendingDraftProjectId, setPendingDraftProjectId] = useState<string | null>(null);

  // The effective project id: for an existing session read from meta; for a
  // draft track our own pending state (newChat({ projectId }) is fire-and-forget,
  // but the ChatPort doesn't reflect a pending draft project in activeSessionMeta
  // because there's no session yet).
  const isDraft = sessionId === null;
  const effectiveProjectId = isDraft ? pendingDraftProjectId : currentProjectId;

  const loadProjects = useCallback(async () => {
    setLoading(true);
    try {
      const list = await archivePort.listProjects();
      setProjects(list);
    } catch (err) {
      surfaceUserActionError(err, {
        area: "composer",
        action: "projects.list",
        message: "Could not load projects.",
      });
      setProjects([]);
    } finally {
      setLoading(false);
    }
  }, [archivePort]);

  // Reset the pending draft project whenever we transition to a real session.
  useEffect(() => {
    if (!isDraft) setPendingDraftProjectId(null);
  }, [isDraft]);

  const activeProject = projects.find((p) => p.id === effectiveProjectId) ?? null;
  const label = activeProject?.name ?? "No project";

  const handleSelect = useCallback(
    async (projectId: string | null) => {
      if (isDraft) {
        // Draft path: update the pending project ref via newChat.
        // newChat() resets the draft — only call it if the project actually changed.
        if (projectId !== pendingDraftProjectId) {
          try {
            await chat.newChat({ projectId });
            setPendingDraftProjectId(projectId);
          } catch (err) {
            surfaceUserActionError(err, {
              area: "composer",
              action: "project.scope",
              details: { projectId },
              message: "Could not update project scope.",
            });
          }
        }
      } else {
        // Existing session path: move via the archive port.
        if (sessionId !== null && projectId !== currentProjectId) {
          try {
            await archivePort.setSessionProject(sessionId, { project_id: projectId });
          } catch (err) {
            surfaceUserActionError(err, {
              area: "composer",
              action: "project.scope",
              details: { projectId, sessionId },
              message: "Could not update project scope.",
            });
          }
        }
      }
    },
    [
      isDraft,
      pendingDraftProjectId,
      currentProjectId,
      sessionId,
      chat,
      archivePort,
    ],
  );

  return (
    <div className="lens-composer-scope-bar u-row">
      <DropdownMenu onOpenChange={(open) => { if (open) void loadProjects(); }}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="lens-composer-scope-chip lens-composer-chip"
            data-scoped={activeProject ? "true" : "false"}
            title={
              activeProject
                ? `Project: ${activeProject.name}. Click to change.`
                : "No project. Click to assign one."
            }
          >
            <Layers className="lens-composer-scope-icon" aria-hidden />
            <span className="lens-composer-scope-label">{label}</span>
            <ChevronDown className="lens-composer-icon-sm u-shrink-0" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="lens-composer-scope-menu">
          <DropdownMenuLabel>Project scope</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onSelect={() => void handleSelect(null)}
            data-active={effectiveProjectId === null ? "true" : "false"}
          >
            <span className="lens-composer-scope-no-project">No project</span>
          </DropdownMenuItem>
          {loading && (
            <DropdownMenuItem disabled>Loading projects…</DropdownMenuItem>
          )}
          {!loading && projects.length === 0 && (
            <DropdownMenuItem disabled>No projects yet</DropdownMenuItem>
          )}
          {!loading && projects.map((project) => (
            <DropdownMenuItem
              key={project.id}
              onSelect={() => void handleSelect(project.id)}
              data-active={project.id === effectiveProjectId ? "true" : "false"}
            >
              {project.name}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
