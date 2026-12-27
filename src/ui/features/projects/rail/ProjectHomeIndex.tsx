import { PROJECTS_CENTER_TITLE } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, ExternalLink, House, MessageSquareWarning, Search, SquarePlus } from "lucide-react";
import type { ProjectMeta } from "@/ports";
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger, IconButton, Input,
} from "@/ui/design/primitives";
import { Chip, EmptyState, Row, SectionHeader, StyledRow } from "@/ui/design/patterns";
import { Identicon } from "@/ui/design/primitives/display/Identicon";
import { useLensDesign } from "@/ui/extensions/projects-dashboard/projectDesign";
import { ListLoading, ProjectsRoomList } from "@/ui/extensions/projects-dashboard/ProjectsRoomList";
import { useProjectsRoom, useShowsProjectsRoom } from "@/ui/extensions/projects-dashboard/projectsRoomStore";
import { useProjectsHomeRail } from "@/ui/extensions/projects-dashboard/projectsHomeCounts";
import {
  ProjectsFleetCompactingBadge,
  ProjectsHomeManagerAvatar,
  useProjectsHomeFleet,
  type ProjectsHomeFleet,
} from "@/ui/extensions/projects-dashboard/ProjectsHomeFleet";
import { useProjectRailAgentsChannels } from "@/ui/extensions/projects-dashboard/ProjectRailAgentsChannels";
import { resolveJobRole, useJobRoles } from "@/stores/workbench/appChrome/jobRolesSettings";
import { projectAccentStyle, projectIconForValue } from "../projectRailData";

type OpenProject = (id: string | null, row?: HTMLElement) => void;

function NeedsCount({ count }: { count: number }) {
  if (!count) return null;
  const label = `${count} need${count === 1 ? "s" : ""} you`;
  return <Chip className="lens-home-rail-count" title={label} aria-label={label}><MessageSquareWarning size={13} aria-hidden="true" />{count}</Chip>;
}

function ProjectHomeFleetGroup({ fleet, projectId }: { fleet: ProjectsHomeFleet; projectId: string }) {
  const [showInactive, setShowInactive] = useState(false);
  const jobRoles = useJobRoles();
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
    const resolvedRole = resolveJobRole(jobRoles, member.jobRole);
    const titleText = [member.label, resolvedRole?.label, member.statusLabel].filter(Boolean).join(" · ");
    return (
      <StyledRow as="button" density="compact" key={member.id} className="lens-home-rail-fleet-member"
        disabled={!member.openable || member.state === "unavailable"}
        onClick={() => fleet.open(member)} title={titleText}>
        <Identicon seed={member.label} /><span>{member.label}</span>
        {member.compacting && <ProjectsFleetCompactingBadge compacting={member.compacting} />}
        {member.linkId === fleet.manager?.linkId && <Chip>PM</Chip>}
      </StyledRow>
    );
  }
  return <>
    {body.ready ? body.body : fleet.members.filter(member => !hiddenIds.has(member.linkId)).map(memberRow)}
    {!body.ready && !fleet.links.length && <EmptyState className="lens-home-rail-empty">{fleet.loaded ? "No agents or channels linked." : "Fleet unavailable."}</EmptyState>}
    {inactive.length > 0 && <>
      <StyledRow className="lens-home-rail-inactive" as="button" density="compact" aria-expanded={showInactive} onClick={() => setShowInactive(!showInactive)}>
        {showInactive ? <ChevronDown size={13} /> : <ChevronRight size={13} />} {inactive.length} inactive
      </StyledRow>
      {showInactive && inactive.map(memberRow)}
    </>}
  </>;
}

function ProjectMenu({ project, fleet, expanded, setExpanded, onOpen }: {
  project: ProjectMeta; fleet: ProjectsHomeFleet | undefined; expanded: boolean; setExpanded(open: boolean): void; onOpen: OpenProject;
}) {
  return <ContextMenuContent>
    <ContextMenuItem onSelect={() => onOpen(project.id, document.activeElement instanceof HTMLElement ? document.activeElement : undefined)}>
      <ExternalLink size={15} /> Go to project
    </ContextMenuItem>
    {fleet?.manager?.openable && (fleet.manager.state === "online" || fleet.manager.state === "offline") &&
      <ContextMenuItem onSelect={() => fleet.open(fleet.manager!)}>Chat with {fleet.manager.label}</ContextMenuItem>}
    <ContextMenuItem onSelect={() => setExpanded(!expanded)}>{expanded ? "Collapse" : "Expand"}</ContextMenuItem>
  </ContextMenuContent>;
}

function StandaloneProjectAgents({ project }: { project: ProjectMeta }) {
  const fleet = useProjectsHomeFleet(project.id);
  if (fleet.failed) {
    return <EmptyState className="lens-home-rail-empty" role="alert">Could not load Fleet.</EmptyState>;
  }
  if (!fleet.loaded && !fleet.links.length) {
    return <EmptyState className="lens-home-rail-empty">Loading Fleet…</EmptyState>;
  }
  return <ProjectHomeFleetGroup projectId={project.id} fleet={fleet} />;
}

function ProjectAgents({ id, project, fleet, standalone = false }: {
  id: string; project: ProjectMeta; fleet: ProjectsHomeFleet | undefined; standalone?: boolean;
}) {
  return <div className="lens-home-rail-fleet" role="group" aria-label={`${project.name} Fleet`} id={id}>
    {fleet ? (
      fleet.failed
        ? <EmptyState className="lens-home-rail-empty" role="alert">Could not load Fleet.</EmptyState>
        : <ProjectHomeFleetGroup projectId={project.id} fleet={fleet} />
    ) : standalone ? (
      <StandaloneProjectAgents project={project} />
    ) : (
      <EmptyState className="lens-home-rail-empty">Loading Fleet…</EmptyState>
    )}
  </div>;
}

/** What the rail adds to a project's line in the list: its menu, who leads it, and its agents. */
function ProjectInRail({ project, fleet, onOpen, children }: {
  project: ProjectMeta; fleet: ProjectsHomeFleet | undefined; onOpen: OpenProject; children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailId = useId();
  const say = `${expanded ? "Hide" : "Show"} the agents of ${project.name}`;
  return <>
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div className="projects-rail-row">
          {children}
          <span className="projects-rail-more">
            {fleet && <ProjectsHomeManagerAvatar fleet={fleet} projectName={project.name} compact />}
            <IconButton variant="ghost" size="icon-sm" aria-expanded={expanded} aria-controls={expanded ? detailId : undefined}
              aria-label={say} title={say} onClick={() => setExpanded(!expanded)}>
              {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
            </IconButton>
          </span>
        </div>
      </ContextMenuTrigger>
      <ProjectMenu {...{ project, fleet, expanded, setExpanded, onOpen }} />
    </ContextMenu>
    {expanded && <ProjectAgents id={detailId} project={project} fleet={fleet} standalone />}
  </>;
}

/** The open Projects Center's list, in the rail. */
export function ProjectsCenterList({ paneId, onOpen, onChosen }: { paneId: string; onOpen: OpenProject; onChosen?(): void }) {
  const room = useProjectsRoom(paneId);
  const { fleets } = useProjectsHomeRail(paneId);
  useShowsProjectsRoom(room ? paneId : null);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (list.current) room?.drawn(list.current); }, [room]);
  return <div ref={list} className="lens-projects-home-rail-index projects-rail" data-rail-band="projects" data-projects-rail={paneId}>
    {room ? <ProjectsRoomList room={room} chosen={onChosen} arrowsChoose entry={(row, drawn) =>
      <ProjectInRail project={row.project} fleet={fleets.get(row.project.id)} onOpen={onOpen}>{drawn}</ProjectInRail>} /> : <ListLoading />}
  </div>;
}

function ProjectHomeRow({ project, count, fleet, standalone, onOpen }: {
  project: ProjectMeta;
  count: number;
  fleet: ProjectsHomeFleet | undefined;
  standalone: boolean;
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
          <Row className="lens-home-rail-project" data-working={work ? "true" : "false"}>
            <StyledRow className="lens-projects-home-rail-row" as="button" density="compact" aria-expanded={expanded} aria-label={project.name}
              aria-controls={expanded ? detailId : undefined} title={hint} onClick={() => setExpanded(!expanded)}>
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span className="lens-projects-home-rail-monogram" style={projectAccentStyle(project)}>
                {project.icon ? <Icon size={15} /> : project.name.slice(0, 2).toLocaleUpperCase()}
                {Boolean(work) && <i className="lens-home-rail-live" />}
              </span>
              <strong>{project.name}</strong>
            </StyledRow>
            {fleet && <ProjectsHomeManagerAvatar fleet={fleet} projectName={project.name} compact />}
            <NeedsCount count={count} />
          </Row>
        </ContextMenuTrigger>
        <ProjectMenu {...{ project, fleet, expanded, setExpanded, onOpen }} />
      </ContextMenu>
      {expanded && <ProjectAgents id={detailId} project={project} fleet={fleet} standalone={standalone} />}
    </div>
  );
}

type IndexProps = {
  homePaneId: string | null;
  /** The Projects Center is what main shows. */
  open?: boolean;
  groups: readonly { project: ProjectMeta }[];
  error: string | null;
  loading?: boolean;
  onOpenProjectDashboard: OpenProject;
  onCreateProject(): void;
  /** After a project was chosen for the page. */
  onChosen?(): void;
};

/** The projects of the rail. In Obsidian Deco they are the open Projects Center's own list. */
export function ProjectHomeIndex({ open = false, onChosen, ...props }: IndexProps) {
  const deco = useLensDesign() === "deco";
  return deco && open && props.homePaneId && !props.error
    ? <ProjectsCenterList paneId={props.homePaneId} onOpen={props.onOpenProjectDashboard} onChosen={onChosen} />
    : <AllProjects {...props} />;
}

function AllProjects({ homePaneId, groups, error, loading = false, onOpenProjectDashboard, onCreateProject }: Omit<IndexProps, "open" | "onChosen">) {
  const [query, setQuery] = useState("");
  const { counts, fleets, total } = useProjectsHomeRail(homePaneId);
  const live = groups.filter(({ project }) => project.status !== "archived");
  const visible = live.filter(({ project }) => project.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    .sort((a, b) => Number(Boolean(fleets.get(b.project.id)?.working)) - Number(Boolean(fleets.get(a.project.id)?.working)));
  return (
    <div className="lens-projects-home-rail-index" data-rail-band="projects">
      <div className="lens-home-rail-search-head">
        <strong>Egregore Lens</strong>
        <label className="lens-projects-home-rail-search"><Search size={14} aria-hidden="true" />
          <Input aria-label="Search projects" onChange={event => setQuery(event.target.value)} placeholder="Search projects…" type="search" value={query} />
        </label>
      </div>
      <div className="lens-home-rail-scroll">
        <StyledRow className="lens-projects-home-rail-row" data-kind="home" as="button" density="compact" selected aria-label={PROJECTS_CENTER_TITLE} aria-current="page" onClick={() => onOpenProjectDashboard(null)}>
          <House size={16} /><strong>{PROJECTS_CENTER_TITLE}</strong><NeedsCount count={total} />
        </StyledRow>
        <SectionHeader className="lens-home-rail-caption">
          Projects
          <IconButton variant="ghost" size="icon-xs" title="Create project" aria-label="Create project" onClick={onCreateProject}><SquarePlus size={13} /></IconButton>
        </SectionHeader>
        {error && <div role="alert" className="lens-rail-meta lens-rail-error">{error}</div>}
        {visible.map(({ project }) => <ProjectHomeRow key={project.id} project={project} fleet={fleets.get(project.id)} standalone={homePaneId === null} count={counts[project.id] ?? 0} onOpen={onOpenProjectDashboard} />)}
        {!visible.length && !error && <EmptyState className="lens-home-rail-empty">{loading ? "Loading projects…" : live.length ? "No projects match." : "No projects yet."}</EmptyState>}
      </div>
    </div>
  );
}
