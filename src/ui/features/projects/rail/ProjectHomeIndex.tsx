import { PROJECTS_CENTER_TITLE } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import { useId, useState } from "react";
import { ChevronDown, ChevronRight, ExternalLink, House, MessageSquareWarning, Search, SquarePlus } from "lucide-react";
import type { ProjectMeta } from "@/ports";
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger, IconButton,
} from "@/ui/design/primitives";
import { Identicon } from "@/ui/design/primitives/display/Identicon";
import { useProjectsHomeRail } from "@/ui/extensions/projects-dashboard/projectsHomeCounts";
import {
  ProjectsHomeManagerAvatar, type ProjectsHomeFleet,
} from "@/ui/extensions/projects-dashboard/ProjectsHomeFleet";
import { useProjectRailAgentsChannels } from "@/ui/extensions/projects-dashboard/ProjectRailAgentsChannels";
import { projectAccentStyle, projectIconForValue } from "../projectRailData";

type OpenProject = (id: string | null, row?: HTMLElement) => void;

function NeedsCount({ count }: { count: number }) {
  if (!count) return null;
  const label = `${count} need${count === 1 ? "s" : ""} you`;
  return <span className="lens-home-rail-count" title={label} aria-label={label}><MessageSquareWarning size={13} aria-hidden="true" />{count}</span>;
}

function ProjectHomeFleetGroup({ fleet, projectId }: { fleet: ProjectsHomeFleet; projectId: string }) {
  const [showInactive, setShowInactive] = useState(false);
  const inactive = fleet.members.filter(member => member.state === "offline");
  const ranks = new Map(fleet.members.map(member => [
    member.linkId, member === fleet.manager ? 0 : member.activity === "working" ? 1 : 2,
  ]));
  const hiddenIds = new Set(inactive.map(member => member.linkId));
  const shownLinks = fleet.links.filter(link => !hiddenIds.has(link.id))
    .sort((a, b) => (ranks.get(a.id) ?? 0) - (ranks.get(b.id) ?? 0));
  const body = useProjectRailAgentsChannels({
    projectId, links: fleet.links, isCurrent: fleet.isCurrent, refreshLinks: fleet.refreshLinks,
    home: { visibleLinkIds: shownLinks.map(link => link.id), managerLinkId: fleet.manager?.linkId ?? null },
  });
  function memberRow(member: ProjectsHomeFleet["members"][number]) {
    return (
      <button type="button" key={member.id} className="lens-home-rail-fleet-member"
        disabled={!member.openable || member.state === "unavailable"}
        onClick={() => fleet.open(member)} title={member.statusLabel}>
        <Identicon seed={member.label} /><span>{member.label}</span>
        {member.linkId === fleet.manager?.linkId && <small>PM</small>}
      </button>
    );
  }
  return <>
    {body.ready && shownLinks.length > 0 ? body.body : fleet.members.filter(member => !hiddenIds.has(member.linkId)).map(memberRow)}
    {!fleet.links.length && <small className="lens-rail-meta lens-rail-muted">{fleet.loaded ? "No agents or channels linked." : "Fleet unavailable."}</small>}
    {inactive.length > 0 && <>
      <button className="lens-home-rail-inactive" type="button" aria-expanded={showInactive} onClick={() => setShowInactive(!showInactive)}>
        {showInactive ? <ChevronDown size={13} /> : <ChevronRight size={13} />} {inactive.length} inactive
      </button>
      {showInactive && inactive.map(memberRow)}
    </>}
  </>;
}

function ProjectHomeRow({ project, count, fleet, onOpen }: {
  project: ProjectMeta;
  count: number;
  fleet: ProjectsHomeFleet | undefined;
  onOpen: OpenProject;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const Icon = projectIconForValue(project.icon);
  const work = fleet?.working;
  const hint = [project.name, work == null ? null : `${work} agent${work === 1 ? "" : "s"} working`, count ? `${count} need you` : null, "Right-click for more"].filter(Boolean).join(" · ");
  return (
    <div>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div className="lens-home-rail-project" data-working={work ? "true" : "false"}>
            <button className="lens-projects-home-rail-row" type="button" aria-expanded={expanded} aria-label={project.name}
              aria-controls={expanded ? detailId : undefined} title={hint} onClick={() => setExpanded(!expanded)}>
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span className="lens-projects-home-rail-monogram" style={projectAccentStyle(project)}>
                {project.icon ? <Icon size={15} /> : project.name.slice(0, 2).toLocaleUpperCase()}
                {Boolean(work) && <i className="lens-home-rail-live" />}
              </span>
              <strong>{project.name}</strong>
            </button>
            {fleet && <ProjectsHomeManagerAvatar fleet={fleet} projectName={project.name} compact />}
            <NeedsCount count={count} />
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => onOpen(project.id, document.activeElement instanceof HTMLElement ? document.activeElement : undefined)}>
            <ExternalLink size={15} /> Go to project
          </ContextMenuItem>
          {fleet?.manager?.openable && (fleet.manager.state === "online" || fleet.manager.state === "offline") &&
            <ContextMenuItem onSelect={() => fleet.open(fleet.manager!)}>Chat with {fleet.manager.label}</ContextMenuItem>}
          <ContextMenuItem onSelect={() => setExpanded(!expanded)}>{expanded ? "Collapse" : "Expand"}</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      {expanded && <div className="lens-home-rail-fleet" role="group" aria-label={`${project.name} Fleet`} id={detailId}>
        {fleet ? <ProjectHomeFleetGroup projectId={project.id} fleet={fleet} /> : <small className="lens-rail-meta lens-rail-muted">Loading Fleet…</small>}
      </div>}
    </div>
  );
}

export function ProjectHomeIndex({ homePaneId, groups, error, onOpenProjectDashboard, onCreateProject }: {
  homePaneId: string | null;
  groups: readonly { project: ProjectMeta }[];
  error: string | null;
  onOpenProjectDashboard: OpenProject;
  onCreateProject(): void;
}) {
  const [query, setQuery] = useState("");
  const { counts, fleets } = useProjectsHomeRail(homePaneId);
  const live = groups.filter(({ project }) => project.status !== "archived");
  const visible = live.filter(({ project }) => project.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    .sort((a, b) => Number(Boolean(fleets.get(b.project.id)?.working)) - Number(Boolean(fleets.get(a.project.id)?.working)));
  return (
    <div className="lens-projects-home-rail-index" data-rail-band="projects">
      <div className="lens-home-rail-search-head">
        <strong>Egregore Lens</strong>
        <label className="lens-projects-home-rail-search"><Search size={14} aria-hidden="true" />
          <input aria-label="Search projects" onChange={event => setQuery(event.target.value)} placeholder="Search projects…" type="search" value={query} />
        </label>
      </div>
      <div className="lens-home-rail-scroll">
        <button className="lens-projects-home-rail-row" data-kind="home" type="button" aria-label={PROJECTS_CENTER_TITLE} aria-current="page" onClick={() => onOpenProjectDashboard(null)}>
          <House size={16} /><strong>{PROJECTS_CENTER_TITLE}</strong><NeedsCount count={Object.values(counts).reduce((total, n) => total + n, 0)} />
        </button>
        <div className="lens-home-rail-caption">
          Projects
          <IconButton variant="ghost" size="icon-xs" title="Create project" aria-label="Create project" onClick={onCreateProject}><SquarePlus size={13} /></IconButton>
        </div>
        {error && <div role="alert" className="lens-rail-meta lens-rail-error">{error}</div>}
        {visible.map(({ project }) => <ProjectHomeRow key={project.id} project={project} fleet={fleets.get(project.id)} count={counts[project.id] ?? 0} onOpen={onOpenProjectDashboard} />)}
        {!visible.length && !error && <span className="lens-rail-meta lens-rail-note lens-rail-muted">{live.length ? "No projects match." : "No projects yet."}</span>}
      </div>
    </div>
  );
}
