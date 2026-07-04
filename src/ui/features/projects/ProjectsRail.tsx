import {
  listInlineRailSections,
  type ProjectRailSurfaceEntry,
} from "./projectRailSlots";
import { Button, Separator } from "@/ui/design/primitives";
import { Settings } from "lucide-react";
import { PromptDialog } from "@/ui/design/patterns";
import { useLayoutPort } from "@/stores/workbench/layout";
import {
  buildRailComposition,
  resolveRegionExit,
  type RailBand,
  type RegionExitPorts,
} from "@/ui/workbench/contracts";
import { requestWorkbenchViewDeactivation } from "@/ui/workbench/routing";
import { getExtensionSurface } from "@/stores/extensions";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import { ProjectsRailSections } from "./rail/ProjectsRailSections";
import type { ProjectsRailSectionBandKind } from "./rail/ProjectsRailSections";
import { useProjectsRailModel } from "./rail/useProjectsRailModel";
import {
  AgentsNavGroup,
  ContributedSurfacesNavGroup,
  PinnedSurfacesNav,
  PrimaryRailNav,
} from "./ProjectRailNav";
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
  const layout = useLayoutPort();
  const ActiveRailRender = rail.activeRailRender;
  const inlineRailSections = listInlineRailSections();
  const railExitAction = resolveRailExitAction(railContract, layout);
  const surfaceIds = uniqueStrings(
    (rail.surfaces.length > 0
      ? rail.surfaces
      : [...rail.pinnedSurfaces, ...rail.groupedSurfaces]
    ).map((surface) => surface.id),
  );
  const composition = buildRailComposition({
    activeProjectId: rail.activeProjectRailScope?.project.id ?? null,
    activeRailSlotId: rail.activeRailSlot?.id ?? null,
    inlineSectionIds: inlineRailSections.map(inlineRailSectionId),
    pinnedSurfaceIds: rail.pinnedSurfaces.map((surface) => surface.id),
    surfaceIds,
  });
  const pinnedSurfaceById = new Map(
    rail.pinnedSurfaces.map((surface) => [surface.id, surface]),
  );
  const groupedSurfaceById = new Map(
    rail.groupedSurfaces.map((surface) => [surface.id, surface]),
  );
  const inlineSectionById = new Map(
    inlineRailSections.map((entry) => [inlineRailSectionId(entry), entry]),
  );

  const renderPrimaryNavBand = (persistent = false) => (
    <div
      key="primary-nav"
      className={
        persistent
          ? "lens-rail-nav u-shrink-0 lens-rail-persistent-new-chat"
          : undefined
      }
      data-rail-band="primary-nav"
    >
      <PrimaryRailNav
        ready={rail.ready}
        onNewChat={() => rail.startNewChat(null)}
        onSearch={rail.openSessionSearch}
        onExit={railExitAction}
      />
    </div>
  );

  const renderNavBand = (band: RailBand) => {
    switch (band.kind) {
      case "primary-nav":
        return renderPrimaryNavBand();
      case "pinned-surfaces":
        return (
          <div key={band.kind} data-rail-band={band.kind}>
            <PinnedSurfacesNav
              surfaces={surfacesForIds(band.surfaceIds, pinnedSurfaceById)}
              activeSurfaceKey={rail.activeSurfaceKey}
              onOpenSurface={(ownerId, surfaceId) =>
                rail.openRailSurface(ownerId, surfaceId)
              }
              onTogglePin={rail.toggleExtensionPin}
            />
          </div>
        );
      case "extensions-group":
        return (
          <div key={band.kind} data-rail-band={band.kind}>
            <div className="lens-rail-divider" />
            <ContributedSurfacesNavGroup
              groupLabel="Extensions"
              open={rail.contributedSurfacesOpen}
              active={
                rail.activePaneContributionId === "extensions" ||
                Boolean(rail.activeRailSlot)
              }
              activeSurfaceKey={rail.activeSurfaceKey}
              surfaces={surfacesForIds(band.surfaceIds, groupedSurfaceById)}
              isPinned={rail.isExtensionPinned}
              onTogglePin={rail.toggleExtensionPin}
              onToggle={() => rail.setContributedSurfacesOpen((value) => !value)}
              onOpenCatalog={() => rail.openAppPane("extensions")}
              onOpenSurface={(ownerId, surfaceId) => {
                rail.openRailSurface(ownerId, surfaceId);
              }}
            />
          </div>
        );
      case "app-pages-group":
        return (
          <div key={band.kind} data-rail-band={band.kind}>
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
        );
      default:
        return null;
    }
  };

  const renderInlineRailBand = (band: Extract<RailBand, { kind: "inline-extension-sections" }>) => {
    const sections = band.sectionIds
      .map((id) => inlineSectionById.get(id))
      .filter((entry): entry is InlineRailSectionEntry => Boolean(entry));
    return (
      <div key={band.kind} data-rail-band={band.kind}>
        {/* Inline extension rail sections (e.g. nexus channels + agents) get
            their OWN bounded region, independent from the project sections
            below — so a long channel list never shoves the projects/sessions
            column around. The host bounds the height; the extension owns its
            internal scroll(s) (nexus scrolls threads + agents separately). */}
        {sections.length > 0 ? (
          <div className="lens-rail-inline-region">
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
        ) : null}
      </div>
    );
  };

  const renderProjectsSections = (
    bands?: readonly ProjectsRailSectionBandKind[],
  ) => (
    <ProjectsRailSections
      activeAncestorIds={rail.activeAncestorIds}
      bands={bands}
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
  );

  const renderSettingsFoot = (banded = false) => (
    <div
      className="u-shrink-0 u-p-2"
      {...(banded ? { "data-rail-band": "settings-foot" } : {})}
    >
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
              }
            : rail.openSettingsPage
        }
      >
        <Settings className="lens-rail-icon" />
        {rail.activeProjectRailScope ? "Project settings" : "Settings"}
      </Button>
    </div>
  );

  return (
    <div className="lens-projects-rail lens-rail-root">
      {composition.mode === "standard" ? (
        <>
          <div className="lens-rail-nav u-shrink-0">
            {composition.bands.map(renderNavBand)}
          </div>

          <Separator />
          {composition.bands.map((band) =>
            band.kind === "inline-extension-sections"
              ? renderInlineRailBand(band)
              : null,
          )}
          <Separator />
          {renderProjectsSections(projectSectionBands(composition.bands))}
          <Separator />
          {renderSettingsFoot(true)}
        </>
      ) : composition.mode === "takeover" ? (
        <>
          {renderPrimaryNavBand(true)}
          {ActiveRailRender ? (
            <div data-rail-takeover-slot={composition.slot}>
              <ActiveRailRender
                addProjectFolder={rail.addRailProjectFolder}
                contract={railContract}
                createProject={rail.handleOpenCreateProject}
                newChatInProject={rail.startNewRailProjectChat}
                openSurface={rail.openRailSurface}
                projects={rail.projects}
              />
            </div>
          ) : null}
        </>
      ) : (
        <>
          {renderPrimaryNavBand(true)}
          {renderProjectsSections()}
          <Separator />
          {renderSettingsFoot()}
        </>
      )}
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

function inlineRailSectionId({ extension, rail }: InlineRailSectionEntry): string {
  return `${extension.id}:${rail.id}`;
}

function projectSectionBands(
  bands: readonly RailBand[],
): ProjectsRailSectionBandKind[] {
  return bands
    .map((band) => band.kind)
    .filter(
      (kind): kind is ProjectsRailSectionBandKind =>
        kind === "running-sessions" ||
        kind === "pinned-sessions" ||
        kind === "projects" ||
        kind === "sessions",
    );
}

function surfacesForIds(
  ids: readonly string[],
  surfacesById: ReadonlyMap<string, ProjectRailSurfaceEntry>,
): ProjectRailSurfaceEntry[] {
  return ids
    .map((id) => surfacesById.get(id))
    .filter((surface): surface is ProjectRailSurfaceEntry => Boolean(surface));
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}
