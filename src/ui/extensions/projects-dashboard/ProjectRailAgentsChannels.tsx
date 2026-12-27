import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ArrowUpRight } from "lucide-react";
import { IconButton } from "@/ui/design/primitives";
import { ProjectWidgetHeaderContext, ProjectWidgetManagerContext } from "@/ui/design/primitives/projectWidgetSlots";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import {
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
  useNavigation,
} from "@/ui/extensions/host";
import { WaitingDiscussions } from "@/ui/features/comments";
import { RegionErrorBoundary } from "@/ui/workbench/layout/RegionErrorBoundary";
import { ProjectManagerControl } from "./ProjectManagerControl";
import { officialProjectIntegration } from "./projectDependencyState";
import { projectIntegrationViewRef } from "./projectIntegrationNavigation";
import { useProjectRuntimeLinkActions } from "./projectRuntimeLinkActions";
import { useProjectDependency } from "./useProjectDependency";

/**
 * The project's agents and channels in the Projects bar: the same provider
 * view, project-manager menu items and link writer the Overview's "Agents and
 * channels" widget used, mounted under Fleet. Row actions, the PM badge and
 * menu, Unlink, the link picker (+) and Open (↗) are the widget's own; a row
 * opens its conversation the way the widget did (a side tab, never replacing
 * the centre).
 *
 * `header` goes in the Fleet section header (the + target and ↗); `body`
 * under it. `ready` is false while the provider is unavailable, so the bar
 * keeps its generic Fleet rows instead.
 */
export function useProjectRailAgentsChannels({
  projectId,
  links,
  refreshLinks,
  isCurrent,
  home,
}: {
  projectId: string;
  links: readonly ProjectRuntimeLink[];
  refreshLinks(): void;
  isCurrent(): boolean;
  /** Restrict a read-only home projection while preserving full open identity. */
  home?: { visibleLinkIds: readonly string[]; managerLinkId: string | null };
}): { ready: boolean; header: ReactNode; body: ReactNode } {
  const registryRevision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  const integrations = useMemo(() => listRegisteredProjectIntegrations(), [registryRevision]);
  const state = useProjectDependency(integrations, "nexus");
  const navigation = useNavigation();
  // A write fence like the dashboard's: visit lifetime tracks whether this
  // rail row is still mounted on the same project (retired on project switch
  // or collapse/unmount), separate from `isCurrent` data freshness so the
  // writer's own read-back refresh never marks an open view as closed.
  const visit = useMemo(() => ({ projectId }), [projectId]);
  const currentVisit = useRef<object | null>(visit);
  currentVisit.current = visit;
  useEffect(() => {
    currentVisit.current = visit;
    return () => {
      if (currentVisit.current === visit) {
        currentVisit.current = null;
      }
    };
  }, [visit]);
  const writer = useProjectRuntimeLinkActions({
    owned: officialProjectIntegration(integrations, "nexus"),
    projectId,
    visit,
    currentVisit,
    refreshDetail: async () => refreshLinks(),
  });
  const [headerSlot, setHeaderSlot] = useState<HTMLSpanElement | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const projectLinks = useMemo(
    () => links.filter((link) => link.project_id === projectId),
    [links, projectId],
  );

  if (state.status !== "ready") return { ready: false, header: null, body: null };
  const contract = state.contract;
  const byId = new Map(projectLinks.map(link => [link.id, link]));
  const visibleLinks = home ? home.visibleLinkIds.flatMap(id => byId.get(id) ?? []) : projectLinks;
  const open = (id: string | null) => {
    if (!isCurrent()) return;
    if (id !== null) {
      if (!visibleLinks.some(link => link.id === id)) return;
      setSelectedId(id);
    }
    const result = contract.open({ projectId, selectedId: id, runtimeLinks: projectLinks });
    // null: refused and reported; an acknowledgement: a side target opened.
    if (result && !("status" in result)) navigation.to(projectIntegrationViewRef(result));
  };
  const openLabel = `Open ${contract.title}`;
  const header = (
    <>
      <span className="lens-rail-section-slot" ref={setHeaderSlot} />
      <IconButton
        variant="ghost"
        size="icon-xs"
        aria-label={openLabel}
        title={openLabel}
        onClick={() => open(null)}
      >
        <ArrowUpRight aria-hidden="true" className="lens-rail-icon-sm" />
      </IconButton>
    </>
  );
  const view = (
    <RegionErrorBoundary label={`${contract.title} in the Projects bar`} resetKey={projectId}>
      <ProjectWidgetHeaderContext.Provider value={headerSlot}>
        <contract.Render
          mode="summary"
          projectId={projectId}
          runtimeLinks={visibleLinks}
          selectedId={selectedId}
          onSelect={open}
          {...(contract.runtimeLinkWrite && writer ? { runtimeLinkActions: writer } : {})}
        />
      </ProjectWidgetHeaderContext.Provider>
    </RegionErrorBoundary>
  );
  const body = (
    <div className="lens-rail-agents-channels" data-testid="project-rail-agents-channels">
      <WaitingDiscussions projectId={projectId} />
      {home ? (
        <ProjectWidgetManagerContext.Provider value={{ linkId: home.managerLinkId, menuItems: new Map(), status: null, compactRows: true }}>
          {view}
        </ProjectWidgetManagerContext.Provider>
      ) : (
        <ProjectManagerControl projectId={projectId} links={links} provider={state}>{view}</ProjectManagerControl>
      )}
    </div>
  );
  return { ready: true, header, body };
}
