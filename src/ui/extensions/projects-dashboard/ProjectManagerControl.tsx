import { useCallback, useEffect, useState } from "react";
import { UserRound, UserRoundX } from "lucide-react";
import { useLensRuntime } from "@/runtime";
import type { ProjectManagerState, ProjectManagerWriteResult, ProjectRuntimeLink } from "@/runtime/types/projects";
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger, Identicon,
} from "@/ui/design/primitives";
import { listRegisteredProjectIntegrations, surfaceUserActionError } from "@/ui/extensions/host";
import { officialProjectIntegration, type ProjectDependencyState } from "./projectDependencyState";

function agentLabel(link: ProjectRuntimeLink) {
  const label = link.metadata?.label;
  return typeof label === "string" && label.trim() ? label : link.target_id;
}

export function ProjectManagerControl({ projectId, links, provider }: {
  projectId: string;
  links: readonly ProjectRuntimeLink[];
  provider: Extract<ProjectDependencyState, { status: "ready" }> | null;
}) {
  const projects = useLensRuntime().projects;
  const [manager, setManager] = useState<ProjectManagerState | null>(null);
  const [saving, setSaving] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [retry, setRetry] = useState(0);

  const apply = useCallback((state: ProjectManagerState) => {
    if (state.project_id === projectId) {
      setManager(previous => previous && previous.revision > state.revision ? previous : state);
      setReadFailed(false);
    }
  }, [projectId]);

  // Every dashboard link read (including a projects_changed refresh) gets
  // the matching designation. A late read cannot undo a newer write.
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => projects.getManager(projectId)).then(
      state => { if (live) apply(state); },
      () => { if (live) setReadFailed(true); },
    );
    return () => { live = false; };
  }, [apply, projects, projectId, links, retry]);

  const declaration = provider?.contract.projectManagerDeclaration;
  const stillActive = declaration?.capture();
  const projectLinks = links.filter(link => link.project_id === projectId);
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
  const name = currentLink ? agentLabel(currentLink) : current?.target_id;
  const stale = manager?.status === "dangling" || Boolean(manager?.vacated_from_row_id || (current && !currentLink));
  const accessibleName = stale ? "Stale project manager" : name ? `Project manager: ${name}` : "Choose project manager";
  const reason = stale ? "The project manager’s agent link was removed or changed."
    : name ? `${name} receives project task comments by default.`
    : candidates.length ? "Choose the default recipient for project task comments." : "Link an agent to choose a project manager.";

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

  if (readFailed) {
    return <Button size="xs" variant="ghost" aria-label="Retry loading project manager"
      title="Could not load the project manager. Click to retry." onClick={() => setRetry(n => n + 1)}>
      <UserRoundX className="lens-projects-button-icon" /> PM
    </Button>;
  }
  const Glyph = stale ? UserRoundX : UserRound;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="xs" variant="outline" aria-label={accessibleName} title={reason}
          disabled={!manager || saving || (!current && !stale && (!stillActive || !candidates.length))}>
          {current && !stale ? <Identicon seed={current.target_id} className="lens-projects-button-icon" />
            : <Glyph className="lens-projects-button-icon" aria-hidden="true" />} PM
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={current?.link_row_id ?? ""}>
          {stillActive && candidates.map(link => (
            <DropdownMenuRadioItem key={link.id} value={link.id} title={`${link.target_id} · ${link.source}`}
              onSelect={() => void change(link)}>
              <Identicon seed={link.target_id} className="lens-projects-button-icon" />
              {agentLabel(link)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {(current || stale) && <>
          {stillActive && candidates.length > 0 && <DropdownMenuSeparator />}
          <DropdownMenuItem onSelect={() => void change(null)}>Clear project manager</DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
