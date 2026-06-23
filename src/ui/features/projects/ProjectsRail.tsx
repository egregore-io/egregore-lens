import { Button, Separator } from "@/ui/design/primitives";
import { Settings } from "lucide-react";
import { PromptDialog } from "@/ui/design/patterns";
import { ProjectsRailSections } from "./rail/ProjectsRailSections";
import { useProjectsRailModel } from "./rail/useProjectsRailModel";
import {
  AgentsNavGroup,
  ContributedSurfacesNavGroup,
  PinnedSurfacesNav,
  PrimaryRailNav,
} from "./ProjectRailNav";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import "./projects-rail.css";

/** Returns true when the base rail nav (New chat, Extensions, Agents) should
 *  be visible — i.e. when neither a rail slot nor a project scope is active. */
export function shouldShowBaseRailNav(
  activeRailSlot: unknown,
  activeProjectRailScope: unknown,
): boolean {
  return !activeRailSlot && !activeProjectRailScope;
}

// Lens-shell concern (not an egregore scaffold). Codex-shape rail:
//   - head: sidebar toggle + back/forward (within-panel navigation)
//   - top nav: New chat, Search, scaffolds/profiles controls
//   - projects: Lens-owned operational buckets that group sessions today and
//     are being upgraded into richer project objects with resources, links,
//     policy, and bundled Project View dashboards.
//   - sessions: every chat the agent has run. Default is a flat
//     reverse-chronological list; a header-level toggle lets the user
//     group by profile (== provider key) instead.
//   - foot: Settings pinned at the bottom.

export function ProjectsRail({
  railContract,
}: Pick<PaneContributionRenderProps, "railContract"> = {}) {
  const rail = useProjectsRailModel();
  const navigation = useNavigation();
  const ActiveRailRender = rail.activeRailRender;

  return (
    <div className="lens-projects-rail lens-rail-root">
      {/* New chat is always one click away regardless of rail state. */}
      {!shouldShowBaseRailNav(rail.activeRailSlot, rail.activeProjectRailScope) && (
        <div className="lens-rail-nav u-shrink-0 lens-rail-persistent-new-chat">
          <PrimaryRailNav
            ready={rail.ready}
            onNewChat={() => rail.startNewChat(null)}
            onSearch={rail.closePage}
          />
        </div>
      )}

      {/* Inside a project the rail morphs: the scoped sections own the column
          (prototype keeps just the home affordance + project sections). */}
      {shouldShowBaseRailNav(rail.activeRailSlot, rail.activeProjectRailScope) && (
        <>
          <div className="lens-rail-nav u-shrink-0">
            <PrimaryRailNav
              ready={rail.ready}
              onNewChat={() => rail.startNewChat(null)}
              onSearch={rail.closePage}
            />
            <PinnedSurfacesNav
              surfaces={rail.pinnedSurfaces}
              activeSurfaceKey={rail.activeSurfaceKey}
              onOpenSurface={(ownerId, surfaceId) =>
                rail.openRailSurface(ownerId, surfaceId)
              }
              onTogglePin={rail.toggleExtensionPin}
            />
            <div className="lens-rail-divider" />
            <ContributedSurfacesNavGroup
              groupLabel="Extensions"
              open={rail.contributedSurfacesOpen}
              active={
                rail.activePaneContributionId === "extensions" ||
                Boolean(rail.activeRailSlot)
              }
              activeSurfaceKey={rail.activeSurfaceKey}
              surfaces={rail.groupedSurfaces}
              isPinned={rail.isExtensionPinned}
              onTogglePin={rail.toggleExtensionPin}
              onToggle={() => rail.setContributedSurfacesOpen((value) => !value)}
              onOpenCatalog={() => rail.openAppPane("extensions")}
              onOpenSurface={(ownerId, surfaceId) => {
                rail.openRailSurface(ownerId, surfaceId);
              }}
            />
            <div className="lens-rail-divider" />
            <AgentsNavGroup
              open={rail.agentsOpen}
              active={
                rail.activePaneContributionId === "agents" ||
                rail.activePaneContributionId === "profiles" ||
                rail.activePaneContributionId === "scaffolds"
              }
              profilesActive={rail.activePaneContributionId === "profiles"}
              scaffoldsActive={rail.activePaneContributionId === "scaffolds"}
              onToggle={() => rail.setAgentsOpen((value) => !value)}
              onOpenAgents={() => rail.openAppPane("agents")}
              onOpenProfiles={() => rail.openAppPane("profiles")}
              onOpenScaffolds={() => rail.openAppPane("scaffolds")}
            />
          </div>

          <Separator />
        </>
      )}

      {rail.activeRailSlot && ActiveRailRender ? (
        <ActiveRailRender
          addProjectFolder={rail.addRailProjectFolder}
          contract={railContract}
          createProject={rail.handleOpenCreateProject}
          newChatInProject={rail.startNewRailProjectChat}
          openSurface={rail.openRailSurface}
          projects={rail.projects}
        />
      ) : (
        <ProjectsRailSections
          activeAncestorIds={rail.activeAncestorIds}
          deletingSessionIds={rail.deletingSessionIds}
          generatingNameIds={rail.generatingNameIds}
          isPinned={rail.isPinned}
          onAddProjectFolder={rail.handleAddProjectFolder}
          onAddSessionToProject={rail.handleAddSessionToProject}
          onArchiveSession={rail.handleSetSessionArchived}
          onCreateProject={rail.handleOpenCreateProject}
          onDeleteSession={rail.handleDeleteSession}
          onGenerateSessionName={rail.handleGenerateSessionName}
          onMoveSessionToProject={rail.handleMoveSessionToProject}
          onOpenSession={rail.openSession}
          onOpenProjectDashboard={(projectId) => {
            rail.openRailSurface(
              "lens.projects",
              "projects-dashboard",
              projectId ? { projectId } : {},
              { chrome: "main", slot: "main", title: "Projects" },
            );
            // record-only: self-realizes above; record so Back can reach it
            // after Task 11 removes the observer. Only projectId is restorable.
            navigation.record({
              kind: "extension-surface",
              extensionId: "lens.projects",
              extensionSurfaceId: "projects-dashboard",
              params: projectId ? { projectId } : {},
            });
          }}
          onRemoveSessionFromProject={rail.handleRemoveSessionFromProject}
          onRenameSession={rail.handleRenameSession}
          onStartNewChat={rail.startNewChat}
          onTogglePin={rail.togglePin}
          pinnedOpen={rail.pinnedOpen}
          pinnedSessions={rail.pinnedSessions}
          projectRailScope={rail.activeProjectRailScope}
          profileGroups={rail.profileGroups}
          projectGroups={rail.projectGroups}
          projectNameById={rail.projectNameById}
          projects={rail.projects}
          projectsError={rail.projectsError}
          projectsOpen={rail.projectsOpen}
          runningOpen={rail.runningOpen}
          runningSessions={rail.runningSessions}
          sessionSectionSessions={rail.sessionSectionSessions}
          sessionTree={rail.sessionTree}
          sessionsError={rail.sessionsError}
          sessionsLoading={rail.sessionsLoading}
          sessionsOpen={rail.sessionsOpen}
          setPinnedOpen={rail.setPinnedOpen}
          setProjectsOpen={rail.setProjectsOpen}
          setRunningOpen={rail.setRunningOpen}
          setSessionsOpen={rail.setSessionsOpen}
          setView={rail.setView}
          shouldHighlightSession={rail.shouldHighlightSession}
          view={rail.view}
        />
      )}

      <Separator />
      <div className="u-shrink-0 u-p-2">
        <Button
          variant="ghost"
          size="sm"
          className="lens-rail-settings"
          onClick={
            rail.activeProjectRailScope
              ? () => {
                  const projectId = rail.activeProjectRailScope!.project.id;
                  rail.openRailSurface(
                    "lens.projects",
                    "projects-dashboard",
                    { projectId, edit: "1" },
                    { chrome: "main", slot: "main", title: "Projects" },
                  );
                  // record-only: edit param is not restorable; only projectId survives
                  navigation.record({
                    kind: "extension-surface",
                    extensionId: "lens.projects",
                    extensionSurfaceId: "projects-dashboard",
                    params: { projectId },
                  });
                }
              : rail.openSettingsPage
          }
        >
          <Settings className="lens-rail-icon" />
          {rail.activeProjectRailScope ? "Project settings" : "Settings"}
        </Button>
      </div>
      <PromptDialog
        open={rail.sessionPrompt !== null}
        title={
          rail.sessionPrompt?.kind === "session-project"
            ? "Add to project"
            : "Rename session"
        }
        label={
          rail.sessionPrompt?.kind === "session-project"
            ? "Project name"
            : "Session title"
        }
        initialValue={
          rail.sessionPrompt?.kind === "session-project"
            ? (rail.sessionPrompt.session.project_id
                ? (rail.projectNameById.get(
                    rail.sessionPrompt.session.project_id,
                  ) ?? "")
                : "")
            : (rail.sessionPrompt?.session.title ?? "")
        }
        confirmLabel={
          rail.sessionPrompt?.kind === "session-project" ? "Add" : "Rename"
        }
        onSubmit={rail.submitSessionPrompt}
        onCancel={rail.cancelSessionPrompt}
      />
    </div>
  );
}
