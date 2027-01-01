import {
  memo, useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode,
} from "react";
import {
  ArrowRight, Ban, ListChecks, ChevronDown, ChevronRight, CircleAlert, CircleCheck, CirclePlay, Eye, Milestone, Pin, RotateCcw, UserRound, Inbox, Info, X,
} from "lucide-react";
import {
  projectIconForValue, surfaceUserActionError, type ProjectMeta,
} from "@/ui/extensions/host";
import { CardSurface, EmptyState, PanelSurface, Row, SectionHeader } from "@/ui/design/patterns";
import { Button, IconButton, ProjectMark, Skeleton } from "@/ui/design/primitives";
import { ProjectCount } from "./ProjectIndicators";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { ProjectLandscape, coverIndex, projectTone } from "@/ui/design/ProjectLandscape";
import "./ProjectsHomeCards.css";

export type ProjectsHomeCardRow = {
  project: ProjectMeta;
  working: number | null;
  needs: number | null;
  blocked: number | null;
  review: number | null;
  progress?: number | null;
  todo?: number;
  backlog?: number;
  ready?: number | null;
  decisions?: number | null;
  manager: ReactNode;
  terms?: string;
  cover?: unknown;
  sources?: number;
  repos?: number;
  team?: number;
  managerName?: string;
  purpose?: string | null;
  previous?: number[];
  completions?: number[];
  pinned?: boolean;
  togglePin?(): void;
  lastActivity?: number;
  online?: number | null;
};

export function ProjectsHomeProjectMark({ project, working, size }: { size?: "default" | "lg"; project: Pick<ProjectMeta, "id" | "name" | "icon" | "color">; working?: number | null }) {
  const Icon = project.icon ? projectIconForValue(project.icon) : null;
  return <ProjectMark size={size} name={project.name} glyph={Icon ? <Icon /> : undefined} color={project.color} working={working} />;
}

type CardsProps = {
  rows: readonly ProjectsHomeCardRow[];
  archived: readonly ProjectMeta[];
  loading?: boolean;
  expandedId: string | null;
  onExpand(id: string | null): void;
  onGo(projectId: string): void;
  onRestore(project: ProjectMeta): Promise<unknown> | void;
  renderNeeds(projectId: string): ReactNode;
  /** C-127: the peek above the project's needs (purpose, active tickets). */
  renderPreview?(project: ProjectMeta): ReactNode;
  /** C-125/C-130: the home's project filter; an empty match says so. */
  filter?: { query: string; clear(): void };
};

function Completions({ row }: { row: ProjectsHomeCardRow }) {
  const { completions, previous = [] } = row;
  if (!completions) return <span title="Completion data unavailable">–</span>;
  const sum = (days: number[]) => days.reduce((n, count) => n + count, 0);
  const total = sum(completions), before = sum(previous), change = total - before;
  if (!total && !before) return <span className="ph-no-done" title="No completions in the last 14 days">—</span>;
  const days = [...previous, ...completions];
  const peak = Math.max(...days, 1);
  return <span className="pc-trend" title={`${total} completed in the last 7 days · ${before} in the previous 7 days`}>
    <span className="pc-bars" aria-hidden="true">
      {days.map((value, i) => <i key={i} style={{
        height: `${Math.max(6, 100 * value / peak)}%`, opacity: !value ? .11 : i < previous.length ? .38 : .98,
      }} />)}
    </span>
    <strong>{total}<span> done</span></strong>
    <small data-up={change > 0}>{change > 0 ? "↗ " + change : change < 0 ? "↘ " + Math.abs(change) : "–"}</small>
  </span>;
}

const ProjectCard = memo(function ProjectCard({ row, open, panelId, onToggleExpand, onGoProject, registerButton }: {
  row: ProjectsHomeCardRow; open: boolean; panelId: string;
  onToggleExpand(projectId: string): void; onGoProject(projectId: string): void;
  registerButton(projectId: string, button: HTMLButtonElement | null): void;
}) {
  const { project, manager } = row;
  const cover = coverIndex(project.id, row.cover);
  const repos = row.repos ?? 0, folders = (row.sources ?? 0) - repos;
  const linked = [repos && `${repos} repo${repos === 1 ? "" : "s"}`, folders && `${folders} folder${folders === 1 ? "" : "s"}`]
    .filter(Boolean).join(" · ");
  const purpose = row.purpose || project.description;
  const onGo = useCallback(() => onGoProject(project.id), [onGoProject, project.id]);
  const toggle = useCallback(() => onToggleExpand(project.id), [onToggleExpand, project.id]);
  const buttonRef = useCallback(
    (button: HTMLButtonElement | null) => registerButton(project.id, button),
    [project.id, registerButton],
  );
  return <CardSurface role="article" className="ph-project-card" hoverable selected={open}
    style={{ "--ph-tone": projectTone(cover) } as React.CSSProperties}>
    <button className="ph-card-toggle" type="button" aria-label={project.name}
      data-project-open={project.id} title={purpose || project.name} onClick={onGo}>
      <span aria-hidden="true" className="ph-cover"><ProjectLandscape index={cover} /></span>
      <span className="ph-card-name">{project.icon && <ProjectsHomeProjectMark project={project} />}{project.name}</span>
      {row.sources != null && <span className="ph-card-meta">
        <span className="ph-card-linked">{linked || "No sources linked"}</span>
        {purpose && <span className="ph-glimpse">{purpose}</span>}
      </span>}
    </button>
    <div className="ph-team">
      {manager != null ? <span className="ph-manager"><span className="ph-sr-only">PM ·</span>{manager}{row.managerName}</span> :
        <button type="button" className="ph-card-assign" onClick={onGo}
          aria-label={`Open ${project.name} to assign a project manager`} title="Open project to assign a project manager">Unassigned</button>}
      {row.team != null && <small title={row.online == null ? undefined : `${row.online} online`}>
        {row.team} {row.team === 1 ? "agent" : "agents"}
      </small>}
    </div>
    <button className="pc-preview" type="button" ref={buttonRef} aria-label={`Preview ${project.name}`}
      aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={toggle}>
      <CardCounts {...row} workOnly />
      <ChevronDown className="ph-peek-chevron" size={15} aria-hidden="true" />
    </button>
    <div className="ph-completed"><Completions row={row} /></div>
    <span className="ph-activity">{row.lastActivity ? activityAge(row.lastActivity) : "–"}</span>
    <div className="ph-card-actions">
      {!!row.needs && <button type="button" className="ph-due" onClick={toggle} aria-label={`Review ${project.name} requests`}>
        <Inbox size={15} aria-hidden="true" />{row.needs}</button>}
      {row.togglePin && <IconButton className="ph-card-icon" size="icon-sm" variant="ghost"
        aria-label={`Pin ${project.name}`} aria-pressed={row.pinned} onClick={row.togglePin}>
        <Pin aria-hidden="true" fill={row.pinned ? "currentColor" : "none"} />
      </IconButton>}
      <IconButton className="ph-card-icon" size="icon-sm" variant="ghost" aria-label={`Go to ${project.name}`} title="Go to project"
        onClick={onGo}><ArrowRight /></IconButton>
    </div>
  </CardSurface>;
});

/**
 * Gate 2 fix 8: a card shows a counter only when it is above zero, each
 * named on hover; when none is, one quiet "–" stands for "none" (its hover
 * says whether the counts are all zero or not known yet).
 */
export function CardCounts({ workOnly, todo, backlog, working, needs, blocked, review, progress = 0, ready = 0, decisions = 0 }:
  Pick<ProjectsHomeCardRow, "working" | "needs" | "blocked" | "review" | "progress" | "ready" | "decisions" | "todo" | "backlog"> & { workOnly?: boolean }) {
  const counts = [
    { key: "working", value: working, label: working === 1 ? "agent working" : "agents working", Icon: UserRound, tone: "working" as const },
    { key: "progress", value: progress, label: "in progress", Icon: CirclePlay },
    { key: "review", value: review, label: "in review", Icon: Eye, tone: "review" as const },
    { key: "ready", value: ready, label: workOnly ? "ready" : ready === 1 ? "needs oversight" : "need oversight", Icon: CircleCheck },
    { key: "decisions", value: decisions, label: decisions === 1 ? "open decision" : "open decisions", Icon: Milestone },
    { key: "needs", value: needs, label: "need action", Icon: CircleAlert, tone: "needs" as const },
    { key: "blocked", value: blocked, label: "blocked", Icon: Ban, tone: "blocked" as const },
  ];
  const visible = workOnly ? counts.filter(c => ["progress", "review", "blocked", "ready"].includes(c.key)) : counts;
  const shown = visible.filter((count) => (count.value ?? 0) > 0);
  const unknown = visible.some((count) => count.value === null);
  const none = unknown ? "Not all counts are known yet" : "Nothing working, waiting, blocked or in review";
  return (
    <span className="ph-card-numbers">
      {shown.length ? shown.map(({ key, value, label, Icon, tone }) => (
        <span key={key} className="ph-card-stat" data-work={key}>
          <ProjectCount className="ph-card-metric" value={value} label={label} Icon={Icon} tone={tone} />
          <span aria-hidden="true">{label}</span>
        </span>
      )) : workOnly && !unknown ? (
        <span className="ph-card-none">{todo ? `${todo} to do` : backlog ? `${backlog} backlog item${backlog === 1 ? "" : "s"}` : "No open tickets"}</span>
      ) : (
        <span className="ph-card-none" title={none} aria-label={none}>–</span>
      )}
    </span>
  );
}

function Details({ id, row, open, onGo, close, renderNeeds, renderPreview }: {
  id: string; row: ProjectsHomeCardRow; open: boolean;
  onGo(): void; close(): void; renderNeeds: CardsProps["renderNeeds"]; renderPreview?: CardsProps["renderPreview"];
}) {
  // Leave the closing panel in its row until the 200ms exit finishes.
  const [leaving, setLeaving] = useState(false);
  useLayoutEffect(() => {
    if (open) { setLeaving(true); return; }
    if (!leaving) return;
    const timer = window.setTimeout(() => setLeaving(false), 200);
    return () => window.clearTimeout(timer);
  }, [open, leaving]);
  if (!open && !leaving) return null;
  return <div className="ph-card-panel-wrap" data-open={open} aria-hidden={!open || undefined}
    style={{ "--ph-tone": projectTone(coverIndex(row.project.id, row.cover)) } as React.CSSProperties}
    ref={node => { if (node) node.inert = !open; }}>
    <div className="ph-card-clip">
      <PanelSurface role="region" id={id} className="ph-card-panel" aria-label={`${row.project.name} details`}>
        <SectionHeader className="ph-card-panel-heading">
          <strong><ListChecks aria-hidden="true" />{renderPreview ? "Active tickets" : "Project details"}</strong>
          {!!row.needs && <ProjectCount className="ph-card-metric" value={row.needs} label="need action" Icon={CircleAlert} tone="needs" />}
          <Button size="sm" className="ph-peek-go" variant="ghost" onClick={onGo}>Go to project <ArrowRight aria-hidden="true" /></Button>
          <IconButton size="icon-sm" variant="ghost" className="ph-card-icon" title="Close" aria-label="Close" onClick={close}><X /></IconButton>
        </SectionHeader>
        {renderPreview?.(row.project)}
        {renderNeeds(row.project.id)}
      </PanelSurface>
    </div>
  </div>;
}

function activityAge(timestamp: number) {
  const age = formatRelativeTime(timestamp);
  return age === "now" ? "Just now" : `${age} ago`;
}

export function ArchivedProjects({ projects, restore }: {
  projects: readonly ProjectMeta[]; restore: CardsProps["onRestore"];
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  async function restoreOne(project: ProjectMeta) {
    setSaving(project.id);
    try { await restore(project); }
    catch (error) {
      surfaceUserActionError(error, { area: "projects", action: "restore-project", message: "Could not restore project" });
    } finally { setSaving(null); }
  }
  return <div className="ph-card-archived">
    <Button size="xs" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? <ChevronDown /> : <ChevronRight />} Archived · {projects.length}
    </Button>
    {open && projects.map(project => <Row key={project.id}>
      <ProjectsHomeProjectMark project={project} /><span>{project.name}</span>
      <Button size="xs" variant="outline" aria-label={`Restore ${project.name}`} disabled={saving !== null}
        onClick={() => void restoreOne(project)}><RotateCcw /> Restore</Button>
    </Row>)}
  </div>;
}

/** C-130: the cards' shape while the first read is on its way. */
function LoadingCards() {
  return (
    <div className="ph-cards-loading" role="status">
      <span className="ph-sr-only">Loading projects…</span>
      <div className="ph-cards-grid ph-cards-skeleton" aria-hidden="true">
        {[0, 1, 2, 3].map((index) => (
          <CardSurface key={index} className="ph-project-card ph-skeleton-card">
            <Skeleton width="calc(var(--lens-space-8) + var(--lens-space-2))" height="calc(var(--lens-space-8) + var(--lens-space-2))" radius="md" />
            <span className="ph-skeleton-lines">
              <Skeleton width="45%" height="var(--lens-space-4)" />
              <Skeleton width="70%" height="var(--lens-space-3)" />
            </span>
          </CardSurface>
        ))}
      </div>
    </div>
  );
}

export function ProjectsHomeCards({ rows, archived, loading = false, expandedId, onExpand, onGo, onRestore, renderNeeds, renderPreview, filter }: CardsProps) {
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const expandedIdRef = useRef(expandedId);
  expandedIdRef.current = expandedId;
  const baseId = useId();
  const close = useCallback(() => {
    const current = expandedIdRef.current;
    if (current) triggers.current.get(current)?.focus();
    onExpand(null);
  }, [onExpand]);
  const registerButton = useCallback((projectId: string, button: HTMLButtonElement | null) => {
    if (button) triggers.current.set(projectId, button);
    else triggers.current.delete(projectId);
  }, []);
  const handleToggleExpand = useCallback((projectId: string) => {
    onExpand(expandedIdRef.current === projectId ? null : projectId);
  }, [onExpand]);
  // Cards and detail panels share one keyed sibling list. A row is only
  // placement: reflow must never give a project's focused form a new parent.
  const cells: ReactNode[] = [];
  for (const row of rows) {
    cells.push(<ProjectCard key={`card-${row.project.id}`} row={row}
        open={expandedId === row.project.id} panelId={`${baseId}-${row.project.id}`}
        registerButton={registerButton}
        onToggleExpand={handleToggleExpand} onGoProject={onGo} />);
    cells.push(<Details key={`panel-${row.project.id}`} id={`${baseId}-${row.project.id}`}
        row={row} open={expandedId === row.project.id}
        close={close} onGo={() => onGo(row.project.id)} renderNeeds={renderNeeds} renderPreview={renderPreview} />);
  }
  return <section className="ph-cards-section" aria-label="Projects">
    <SectionHeader className="ph-cards-heading ph-sr-only">
      <h2>Projects</h2>
      {!loading || rows.length ? <span className="ph-cards-count">{rows.length}</span> : null}
      <span className="ph-cards-hint">Open a project or use its counts to preview active tickets</span>
    </SectionHeader>
    {loading && rows.length === 0 && !filter?.query ? (
      <LoadingCards />
    ) : filter?.query && rows.length === 0 ? (
      <EmptyState className="ph-cards-empty" role="status">
        <span>No projects match “{filter.query}”.</span>
        <Button size="xs" variant="outline" onClick={filter.clear}>Clear filter</Button>
      </EmptyState>
    ) : (
      <>
        {!!rows.length && <div className="ph-column-labels">
          <span>Project</span><span>Manager &amp; team</span><span>Work</span>
          <span title="Completions over 7 days compared with the previous 7 days">Done · 7 days <Info size={14} /></span>
          <span>Latest</span>
        </div>}
        <div className="ph-cards-grid"
          onKeyDown={event => { if (expandedId && event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); close(); } }}>
          {cells}
        </div>
        {!!archived.length && <ArchivedProjects projects={archived} restore={onRestore} />}
      </>
    )}
  </section>;
}
