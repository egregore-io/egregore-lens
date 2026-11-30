import { PROJECTS_CENTER_TITLE } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import { ProjectsNeedsBadge } from "@/ui/extensions/projects-dashboard/ProjectsNeedsBadge";
import { useEffect } from "react";
import { listInlineRailSections } from "./projectRailSlots";
import { Button, Separator } from "@/ui/design/primitives";
import { Settings } from "lucide-react";
import { PromptDialog } from "@/ui/design/patterns";
import { useLayoutMax, useLayoutPort } from "@/stores/workbench/layout";
import {
  resolveRegionExit,
  type RegionExitPorts,
} from "@/ui/workbench/contracts";
import { requestWorkbenchViewDeactivation } from "@/ui/workbench/routing";
import { getExtensionSurface } from "@/stores/extensions";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import {
  getRailShellState,
  setRailDomain,
  setRailShellMode,
  useRailShell,
} from "@/stores/workbench/railShell";
import { ProjectsRailSections } from "./rail/ProjectsRailSections";
import { projectDashboardProjectId } from "./rail/projectRailScope";
import { useProjectsRailModel } from "./rail/useProjectsRailModel";
import { PrimaryRailNav } from "./ProjectRailNav";
import { RailSpine } from "./RailSpine";
import {
  AgentsDomainPanel,
  ExtensionsDomainPanel,
} from "./RailDomainPanels";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import type { LayoutPort } from "@/ports";
import "./projects-rail.css";

type ReplaceableRegionId = Parameters<LayoutPort["replaceRegionSurface"]>[0];
type RailExitLayoutPort = Pick<
  LayoutPort,
  "state" | "closeSurface" | "openSurface" | "replaceRegionSurface"
>;
type InlineRailSectionEntry = ReturnType<typeof listInlineRailSections>[number];

/** Returns true when the base rail nav (New chat, Extensions, Agents) should
 *  be visible — i.e. when neither a rail slot nor a project scope is active. */
export function shouldShowBaseRailNav(
  activeRailSlot: unknown,
  activeProjectRailScope: unknown,
): boolean {
  return !activeRailSlot && !activeProjectRailScope;
}

/** A surface presents as a primary chat (presentation contract) when either the
 * materialized instance declares it, or its extension-surface contribution does.
 * Reading the contribution covers open paths that don't thread presentation onto
 * the instance (e.g. paneActivation's tab open). */
function surfacePresentsAsChat(surface: SurfaceInstance): boolean {
  if (surface.presentation === "chat") return true;
  if (surface.extensionId && surface.extensionSurfaceId) {
    const match = getExtensionSurface(
      surface.extensionId,
      surface.extensionSurfaceId,
    );
    if (match?.surface.presentation === "chat") return true;
  }
  return false;
}

export function resolveRailExitAction(
  railContract: PaneContributionRenderProps["railContract"] | undefined,
  layout: RailExitLayoutPort,
): (() => void) | undefined {
  const ports: RegionExitPorts = {
    deactivateView: requestWorkbenchViewDeactivation,
    closeSurface: layout.closeSurface,
    replaceRegionSurface: (regionId, base) =>
      layout.replaceRegionSurface(regionId as ReplaceableRegionId, base),
    openSurface: layout.openSurface,
  };
  if (railContract?.exit) return resolveRegionExit(railContract.exit, ports);

  const activeMainSurfaceId = layout.state.regions.main.activeSurfaceId;
  if (!activeMainSurfaceId) return undefined;
  const activeMainSurface = layout.state.surfaces[activeMainSurfaceId];
  if (!activeMainSurface || activeMainSurface.kind === "chat") return undefined;
  // A surface that declares itself a chat projection (presentation contract) is
  // treated like a native chat: no "Back to chat" exit — you're already in a
  // conversation (e.g. a nexus session lane). The plugin owns this declaration;
  // read it from the instance, else from the surface contribution (open paths
  // that don't thread it onto the instance still honor the contract).
  if (surfacePresentsAsChat(activeMainSurface)) return undefined;
  if (activeMainSurface.closePolicy === "locked") return undefined;
  if (activeMainSurface.exit) {
    return resolveRegionExit(activeMainSurface.exit, ports);
  }
  return () => layout.closeSurface(activeMainSurface.id);
}

// Lens-shell concern (not an egregore scaffold). Collapsible-spine rail
// (Earl 2026-07-05, internal/design/left-rail-spine.html):
//   - spine: 46px icon column, always present while the rail shows — core
//     domains (Sessions, Agents libraries), pinned extensions, new chat,
//     extension browser, settings, collapse.
//   - panel: ONE domain at a time next to the spine; collapses to spine-only.
//   - fully hidden = the existing left-region close (File menu / hotkey).
// The old stacked nav-tree (New chat/Search/Extensions/Agents folds above the
// session sections) is gone; those live behind spine icons now.

export function ProjectsRail({
  railContract,
}: Pick<PaneContributionRenderProps, "railContract"> = {}) {
  const rail = useProjectsRailModel();
  const layout = useLayoutPort();
  const { setSlotOpen } = useLayoutMax();
  const shell = useRailShell();
  const ActiveRailRender = rail.activeRailRender;
  const inlineRailSections = listInlineRailSections();
  const activeOwnerId = rail.activeRailSlot?.ownerId ?? null;
  const activeMainSurfaceId = layout.state.regions.main.activeSurfaceId;
  const activeMainSurface = activeMainSurfaceId
    ? layout.state.surfaces[activeMainSurfaceId]
    : null;
  const projectsConsoleActive =
    activeMainSurface?.kind === "extension" &&
    activeMainSurface.extensionId === "lens.projects" &&
    activeMainSurface.extensionSurfaceId === "projects-dashboard";
  const projectsShortcut = rail.surfaces.find((entry) =>
    entry.ownerId === "lens.projects" && entry.surfaceId === "projects-dashboard",
  );

  // The panel follows extension takeovers: an extension surface active in main
  // points the panel at that extension's rail (nexus channels stay up while a
  // conversation is open); leaving it falls back to sessions. Never a trap —
  // every spine icon stays clickable throughout.
  useEffect(() => {
    if (projectsConsoleActive) {
      setRailDomain("sessions");
    } else if (activeOwnerId) {
      setRailDomain(`ext:${activeOwnerId}`);
    } else if (getRailShellState().domain.startsWith("ext:")) {
      setRailDomain("sessions");
    }
  }, [activeOwnerId, projectsConsoleActive]);

  const collapseStep = () => {
    if (shell.mode === "expanded") {
      setRailShellMode("spine");
      return;
    }
    // Spine-only → fully hidden: the plain left-region close the File menu
    // (and Cmd/Ctrl+B) already restores from.
    layout.closeRegion("left");
    setSlotOpen("left", false);
  };

  const renderProjectsSections = () => (
    <ProjectsRailSections
      homePaneId={activeMainSurfaceId}
      activeAncestorIds={rail.activeAncestorIds}
      activeDashboardProjectId={
        projectsConsoleActive ? projectDashboardProjectId(activeMainSurface) : null
      }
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
          { chrome: "main", slot: "main", title: projectId ? "Control Center" : PROJECTS_CENTER_TITLE },
        );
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
      projectsLoading={rail.projectsLoading}
      projectsOpen={rail.projectsOpen}
      projectsHomeActive={rail.projectsHomeActive}
      runningOpen={rail.runningOpen}
      runningSessions={rail.runningSessions}
      sessionSectionSessions={rail.sessionSectionSessions}
      sessionSectionSummary={rail.sessionSectionSummary}
      sessionSourceById={rail.sessionSourceById}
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
  );

  const renderExtensionPanel = (ownerId: string) => {
    if (
      rail.activeRailSlot &&
      rail.activeRailSlot.ownerId === ownerId &&
      ActiveRailRender
    ) {
      return (
        <div
          className="lens-rail-domain-panel"
          data-rail-takeover-slot={rail.activeRailSlot.id}
        >
          <ActiveRailRender
            addProjectFolder={rail.addRailProjectFolder}
            contract={railContract}
            createProject={rail.handleOpenCreateProject}
            newChatInProject={rail.startNewRailProjectChat}
            openSurface={rail.openRailSurface}
            projects={rail.projects}
          />
        </div>
      );
    }
    const sections = inlineRailSections.filter(
      (entry): entry is InlineRailSectionEntry =>
        entry.extension.id === ownerId,
    );
    if (sections.length > 0) {
      return (
        <div
          className="lens-rail-domain-panel lens-rail-ext-sections"
          data-rail-domain={`ext:${ownerId}`}
        >
          {sections.map(({ extension, rail: contribution }) => {
            const SectionRender = contribution.Render;
            return (
              <div
                key={`inline:${extension.id}:${contribution.id}`}
                className="lens-rail-inline-host"
                data-rail-inline-section={contribution.id}
              >
                <SectionRender
                  activePane={null as never}
                  contribution={contribution}
                  contract={null as never}
                  extension={extension}
                />
              </div>
            );
          })}
        </div>
      );
    }
    return (
      <div className="lens-rail-domain-panel" data-rail-domain={`ext:${ownerId}`}>
        <div className="lens-rail-panel-note">
          Open a surface from this extension to see its rail here.
        </div>
      </div>
    );
  };

  const renderDomainPanel = (domain: typeof shell.domain) => {
    if (domain === "agents") {
      return (
        <AgentsDomainPanel
          profilesActive={rail.activePaneContributionId === "profiles"}
          scaffoldsActive={rail.activePaneContributionId === "scaffolds"}
          onOpenAgents={() => rail.openAppPane("agents")}
          onOpenProfiles={() => rail.openAppPane("profiles")}
          onOpenScaffolds={() => rail.openAppPane("scaffolds")}
        />
      );
    }
    if (domain === "extensions") {
      return (
        <ExtensionsDomainPanel
          pinnedSurfaces={rail.pinnedSurfaces}
          groupedSurfaces={rail.groupedSurfaces}
          activeSurfaceKey={rail.activeSurfaceKey}
          onOpenSurface={(ownerId, surfaceId) =>
            rail.openRailSurface(ownerId, surfaceId)
          }
          onTogglePin={rail.toggleExtensionPin}
          onOpenCatalog={() => rail.openAppPane("extensions")}
        />
      );
    }
    if (domain.startsWith("ext:")) {
      return renderExtensionPanel(domain.slice(4));
    }
    return (
      <div className="lens-rail-domain-panel" data-rail-domain="sessions">
        {!rail.projectsHomeActive && (
          <>
            <div className="lens-rail-nav u-shrink-0" data-rail-band="primary-nav">
              <PrimaryRailNav
                ready={rail.ready}
                onNewChat={() => rail.startNewChat(null)}
                onSearch={rail.openSessionSearch}
              />
            </div>
            <Separator />
          </>
        )}
        {renderProjectsSections()}
        {rail.activeProjectRailScope ? (
          <>
            <Separator />
            <div className="u-shrink-0 u-p-2">
              <Button
                variant="ghost"
                size="sm"
                className="lens-rail-settings"
                onClick={() => {
                  const projectId = rail.activeProjectRailScope!.project.id;
                  rail.openRailSurface(
                    "lens.projects",
                    "projects-dashboard",
                    { projectId, edit: "1" },
                    { chrome: "main", slot: "main", title: "Control Center" },
                  );
                }}
              >
                <Settings className="lens-rail-icon" />
                Project settings
              </Button>
            </div>
          </>
        ) : null}
      </div>
    );
  };

  return (
    <div
      className="lens-projects-rail lens-rail-root lens-rail-shell"
      data-rail-mode={shell.mode}
    >
      <RailSpine
        shell={shell}
        pinned={rail.pinnedSurfaces}
        activeExtensionOwnerId={activeOwnerId}
        ready={rail.ready}
        running={rail.runningSessions.length}
        projects={projectsShortcut && {
          entry: projectsShortcut,
          active: projectsConsoleActive,
          renderCount: (render) => <ProjectsNeedsBadge
            homePaneId={rail.projectsHomeActive ? activeMainSurfaceId : null}
            projects={rail.projects}
            projectsInventoryWitness={rail.projectsInventoryWitness}
            sessions={rail.sessionsLoading || rail.sessionsError ? null : rail.sessions}
          >{render}</ProjectsNeedsBadge>,
          open: () => rail.openRailSurface("lens.projects", "projects-dashboard", {}, {
            chrome: "main", slot: "main", title: PROJECTS_CENTER_TITLE,
          }),
        }}
        renderPeek={
          shell.mode === "spine"
            ? (domain) => (
                <div className="lens-rail-peek">{renderDomainPanel(domain)}</div>
              )
            : undefined
        }
        onNewChat={() => rail.startNewChat(null)}
        onOpenPinned={(entry) => {
          setRailDomain(`ext:${entry.ownerId}`);
          setRailShellMode("expanded");
          rail.openRailSurface(entry.ownerId, entry.surfaceId);
        }}
        onOpenSettings={rail.openSettingsPage}
        onCollapse={collapseStep}
      />
      {shell.mode === "expanded" ? (
        <div className="lens-rail-panel">{renderDomainPanel(shell.domain)}</div>
      ) : null}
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
