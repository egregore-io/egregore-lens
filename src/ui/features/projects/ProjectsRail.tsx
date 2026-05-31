import { Button, Separator } from "@/ui/design/primitives";
import { Settings } from "lucide-react";
import { CreateProjectModal } from "./CreateProjectModal";
import { ProjectsRailSections } from "./rail/ProjectsRailSections";
import { useProjectsRailModel } from "./rail/useProjectsRailModel";
import {
  AgentsNavGroup,
  ExtensionsNavGroup,
  PrimaryRailNav,
} from "./ProjectRailNav";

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

export function ProjectsRail() {
  const rail = useProjectsRailModel();
  const ActiveRailRender = rail.activeRailRender;

  return (
    // lens-header-offset reserves space for the transparent AppHeader overlay above
    // (the rail-control buttons live in that strip). See PanelSurface for
    // the same pattern on chat / explorer / notes.
    <div className="lens-projects-rail lens-header-offset flex h-full w-full flex-col">
      {!rail.activeRailSlot && (
        <>
          <div className="flex flex-col gap-0.5 px-2 py-2">
            <PrimaryRailNav
              ready={rail.ready}
              onNewChat={() => rail.startNewChat(null)}
              onSearch={rail.closePage}
            />
            <div className="my-1 border-t border-white/[0.04]" />
            <ExtensionsNavGroup
              open={rail.extensionsOpen}
              active={
                rail.activePaneContributionId === "extensions" ||
                Boolean(rail.activeRailSlot)
              }
              activeExtensionSurfaceKey={rail.activeExtensionSurfaceKey}
              extensionSurfaces={rail.extensionSurfaces}
              onToggle={() => rail.setExtensionsOpen((value) => !value)}
              onOpenExtensions={() => rail.openPage("extensions")}
              onOpenExtensionSurface={(extensionId, surfaceId) => {
                rail.openRailExtensionSurface(extensionId, surfaceId);
              }}
            />
            <div className="my-1 border-t border-white/[0.04]" />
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
              onOpenAgents={() => rail.openPage("agents")}
              onOpenProfiles={() =>
                rail.openPage("profiles", { kind: "catalog" })
              }
              onOpenScaffolds={() =>
                rail.openPage("scaffolds", { kind: "catalog" })
              }
            />
          </div>

          <Separator />
        </>
      )}

      {rail.activeRailSlot && ActiveRailRender ? (
        <ActiveRailRender
          addProjectFolder={rail.addRailProjectFolder}
          createProject={rail.handleOpenCreateProject}
          newChatInProject={rail.startNewRailProjectChat}
          openExtensionSurface={rail.openRailExtensionSurface}
          projects={rail.projects}
        />
      ) : (
        <ProjectsRailSections
          activeAncestorIds={rail.activeAncestorIds}
          generatingNameIds={rail.generatingNameIds}
          isPinned={rail.isPinned}
          onAddProjectFolder={rail.handleAddProjectFolder}
          onAddSessionToProject={rail.handleAddSessionToProject}
          onArchiveSession={rail.handleSetSessionArchived}
          onCreateProject={rail.handleOpenCreateProject}
          onGenerateSessionName={rail.handleGenerateSessionName}
          onMoveSessionToProject={rail.handleMoveSessionToProject}
          onOpenSession={rail.openSession}
          onRemoveSessionFromProject={rail.handleRemoveSessionFromProject}
          onRenameSession={rail.handleRenameSession}
          onStartNewChat={rail.startNewChat}
          onTogglePin={rail.togglePin}
          pinnedOpen={rail.pinnedOpen}
          pinnedSessions={rail.pinnedSessions}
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
      <div className="px-2 py-2">
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-start gap-2"
          onClick={rail.openSettingsPage}
        >
          <Settings className="size-4" />
          Settings
        </Button>
      </div>
      <CreateProjectModal
        open={rail.createProjectModalOpen}
        onOpenChange={rail.setCreateProjectModalOpen}
        onCreate={rail.handleCreateProject}
        pickNativeFolderPath={rail.windows.pickFolderPath}
      />
    </div>
  );
}
