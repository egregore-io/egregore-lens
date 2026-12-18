import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { UserRoundX } from "lucide-react";
import { useLensRuntime } from "@/runtime";
import type { ProjectManagerState, ProjectManagerWriteResult, ProjectRuntimeLink } from "@/runtime/types/projects";
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/ui/design/primitives";
import { ProjectWidgetManagerContext } from "@/ui/design/primitives/projectWidgetSlots";
import {
  listRegisteredProjectIntegrations,
  surfaceUserActionError,
} from "@/ui/extensions/host";
import {
  getCachedProjectManagerSafe,
  readProjectManagerCachedSafe,
  seedProjectManagerCacheSafe,
} from "./projectReadCacheAccess";
import { officialProjectIntegration, type ProjectDependencyState } from "./projectDependencyState";

// The plugin receives opaque presentation elements. The Projects host alone
// resolves their row ids and dispatches the guarded C41 writes.
const ManagerControls = createContext<{
  renderItem(id: string): ReactNode;
  renderStatus(): ReactNode;
} | null>(null);

function ManagerMenuItem({ id }: { id: string }) {
  return useContext(ManagerControls)?.renderItem(id) ?? null;
}

function ManagerStatus() {
  return useContext(ManagerControls)?.renderStatus() ?? null;
}

export function ProjectManagerControl({ projectId, links, provider, children }: {
  children: ReactNode;
  projectId: string;
  links?: readonly ProjectRuntimeLink[];
  provider: Extract<ProjectDependencyState, { status: "ready" }> | null;
}) {
  const projects = useLensRuntime().projects;
  const [manager, setManager] = useState<ProjectManagerState | null>(
    () => getCachedProjectManagerSafe(projects, projectId),
  );
  const [saving, setSaving] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  const apply = useCallback((state: ProjectManagerState) => {
    if (state.project_id === projectId) {
      seedProjectManagerCacheSafe(projects, projectId, state);
      setManager(previous => previous && previous.revision > state.revision ? previous : state);
      setReadFailed(false);
    }
  }, [projectId, projects]);

  // Every dashboard link read (including a projects_changed refresh) gets
  // the matching designation. A late read cannot undo a newer write.
  useEffect(() => {
    if (!links) return;
    let live = true;
    readProjectManagerCachedSafe(projects, projectId).then(
      state => { if (live) apply(state); },
      () => { if (live) setReadFailed(true); },
    );
    return () => { live = false; };
  }, [apply, projects, projectId, links, retry]);

  const declaration = provider?.contract.projectManagerDeclaration;
  const stillActive = declaration?.capture();
  const projectLinks = (links ?? []).filter(link => link.project_id === projectId);
  const linkIds = new Set(manager?.link_set);
  const candidates = projectLinks.filter(link =>
    link.source && linkIds.has(link.id) &&
    declaration?.kinds.includes(link.kind) &&
    (!link.provider_id || (link.provider_id === provider?.pluginId && link.integration_id === provider.contract.id)),
  );
  const current = manager?.status === "set" ? manager.link : null;
  const currentLink = current && projectLinks.find(link =>
    link.id === current.link_row_id && link.kind === current.kind &&
    link.source === current.source && link.target_id === current.target_id,
  );
  const stale = manager?.status === "dangling" || Boolean(manager?.vacated_from_row_id || (current && !currentLink));

  async function change(link: ProjectRuntimeLink | null) {
    if (!manager || saving) return;
    const expected = {
      designation_revision: manager.revision,
      link_set: projectLinks.map(link => link.id),
    };
    setSaving(true);
    try {
      let result: ProjectManagerWriteResult;
      if (link) {
        const registered = officialProjectIntegration(listRegisteredProjectIntegrations(), "nexus");
        if (!declaration || !link.source || registered?.integration !== provider?.contract || !stillActive?.()) {
          throw new Error("The agent provider changed. Choose the project manager again.");
        }
        result = await projects.setManager(projectId, { ...expected, eligible_kinds: declaration.kinds }, {
          link_row_id: link.id, kind: link.kind, target_id: link.target_id, source: link.source,
          evidence: { observed_at: Date.now(), source: link.source },
        });
      } else {
        result = await projects.clearManager(projectId, expected);
      }
      apply(result.state);
      if (result.status === "conflict" || result.status === "unavailable") {
        throw new Error(result.message);
      }
    } catch (error) {
      surfaceUserActionError(error, {
        area: "projects",
        action: "set-project-manager",
        message: "Could not update project manager",
      });
    } finally {
      setSaving(false);
    }
  }

  const activeId = currentLink?.id ?? null;
  const targets = new Map<string, ProjectRuntimeLink | null>();
  if (!readFailed) {
    if (stillActive) for (const link of candidates) targets.set(link.id, link);
    if (activeId) targets.set(activeId, null); // Clear is a host action, even if the provider retired.
  }
  const menuItems = new Map(Array.from(targets.keys(), id => [id, <ManagerMenuItem key={id} id={id} />] as const));

  function renderItem(id: string) {
    const target = targets.get(id);
    if (target === undefined) return null;
    return (
      <DropdownMenuItem disabled={saving} onSelect={() => void change(target)}>
        {target ? "Make PM" : "Remove as PM"}
      </DropdownMenuItem>
    );
  }

  function renderStatus() {
    if (readFailed) {
      return (
        <Button size="xs" variant="ghost" aria-label="Retry loading project manager"
          title="Could not load the project manager. Click to retry." onClick={() => setRetry(n => n + 1)}>
          <UserRoundX className="lens-projects-button-icon" /> PM
        </Button>
      );
    }
    // A previously assigned PM can still be cleared if its provider is unavailable.
    const label = currentLink?.metadata.label;
    const statusText = stale ? "Stale PM" : typeof label === "string" && label.trim()
      ? label : currentLink?.target_id;
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="xs" variant="outline" aria-label={stale ? "Stale project manager" : `Project manager: ${statusText}`}
            title={stale ? "The project manager’s agent link was removed or changed." : "Project manager"} disabled={saving}>
            <UserRoundX className="lens-projects-button-icon" aria-hidden="true" /> {statusText}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuItem onSelect={() => void change(null)}>Clear project manager</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <ManagerControls.Provider value={{ renderItem, renderStatus }}>
      <ProjectWidgetManagerContext.Provider value={{
        linkId: activeId,
        menuItems,
        status: readFailed || stale || (!provider && activeId) ? <ManagerStatus /> : null,
      }}>
        {children}
      </ProjectWidgetManagerContext.Provider>
    </ManagerControls.Provider>
  );
}
