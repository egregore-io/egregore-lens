import {
  useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode,
} from "react";
import {
  ArrowUpRight, Ban, ChevronDown, ChevronRight, CircleAlert, Eye, RotateCcw, UserRound, UserRoundPlus, X,
} from "lucide-react";
import {
  projectIconForValue, surfaceUserActionError, type ProjectMeta,
} from "@/ui/extensions/host";
import { CardSurface, EmptyState, PanelSurface, Row, SectionHeader } from "@/ui/design/patterns";
import { Button, IconButton, ProjectMark, Skeleton } from "@/ui/design/primitives";
import { ProjectCount } from "./ProjectIndicators";
import "./ProjectsHomeCards.css";

export type ProjectsHomeCardRow = {
  project: ProjectMeta;
  working: number | null;
  needs: number | null;
  blocked: number | null;
  review: number | null;
  manager: ReactNode;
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

function ProjectCard({ row, open, panelId, toggle, onGo, buttonRef }: {
  row: ProjectsHomeCardRow; open: boolean; panelId: string;
  toggle(): void; onGo(): void; buttonRef(button: HTMLButtonElement | null): void;
}) {
  const { project, working, needs, blocked, review, manager } = row;
  return <CardSurface role="article" className="ph-project-card" hoverable selected={open}>
    <Button className="ph-card-toggle" variant="ghost" ref={buttonRef}
      aria-label={project.name} aria-expanded={open} aria-controls={open ? panelId : undefined}
      onClick={toggle}>
      <ProjectsHomeProjectMark project={project} working={working} size="lg" />
      <span className="ph-card-name" title={project.name}>{project.name}</span>
      <CardCounts working={working} needs={needs} blocked={blocked} review={review} />
    </Button>
    <div className="ph-card-actions">
      {manager ?? <IconButton size="icon-xs" variant="outline" className="ph-card-assign" onClick={onGo}
        aria-label={`Open ${project.name} to assign a project manager`} title="Open project to assign a project manager">
        <UserRoundPlus aria-hidden="true" />
      </IconButton>}
      <IconButton className="ph-card-icon" size="icon-sm" variant="ghost" aria-label={`Go to ${project.name}`} title="Go to project"
        onClick={onGo}><ArrowUpRight /></IconButton>
    </div>
  </CardSurface>;
}

/**
 * Gate 2 fix 8: a card shows a counter only when it is above zero, each
 * named on hover; when none is, one quiet "–" stands for "none" (its hover
 * says whether the counts are all zero or not known yet).
 */
export function CardCounts({ working, needs, blocked, review }: Pick<ProjectsHomeCardRow, "working" | "needs" | "blocked" | "review">) {
  const counts = [
    { key: "working", value: working, label: working === 1 ? "agent working" : "agents working", Icon: UserRound, tone: "working" as const },
    { key: "needs", value: needs, label: "need action", Icon: CircleAlert, tone: "needs" as const },
    { key: "blocked", value: blocked, label: "blocked", Icon: Ban, tone: "blocked" as const },
    { key: "review", value: review, label: "in review", Icon: Eye, tone: "review" as const },
  ];
  const shown = counts.filter((count) => (count.value ?? 0) > 0);
  const unknown = counts.some((count) => count.value === null);
  const none = unknown ? "Not all counts are known yet" : "Nothing working, waiting, blocked or in review";
  return (
    <span className="ph-card-numbers">
      {shown.length ? shown.map(({ key, value, label, Icon, tone }) => (
        <ProjectCount key={key} className="ph-card-metric" value={value} label={label} Icon={Icon} tone={tone} />
      )) : (
        <span className="ph-card-none" title={none} aria-label={none}>–</span>
      )}
    </span>
  );
}

function Details({ id, row, open, pointer, onGo, close, renderNeeds, renderPreview }: {
  id: string; row: ProjectsHomeCardRow; open: boolean; pointer: string;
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
    ref={node => { if (node) node.inert = !open; }}
    style={{ "--ph-pointer": pointer } as CSSProperties}>
    <div className="ph-card-clip">
      <PanelSurface role="region" id={id} className="ph-card-panel" aria-label={`${row.project.name} details`}>
        <SectionHeader className="ph-card-panel-heading">
          <ProjectsHomeProjectMark project={row.project} /> <strong>{row.project.name}</strong>
          {!!row.needs && <ProjectCount className="ph-card-metric" value={row.needs} label="need action" Icon={CircleAlert} tone="needs" />}
          <Button size="xs" variant="outline" onClick={onGo}><ArrowUpRight /> Go to project</Button>
          <IconButton size="icon-sm" variant="ghost" className="ph-card-icon" title="Close" aria-label="Close" onClick={close}><X /></IconButton>
        </SectionHeader>
        {renderPreview?.(row.project)}
        {renderNeeds(row.project.id)}
      </PanelSurface>
    </div>
  </div>;
}

function ArchivedProjects({ projects, restore }: {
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
      {open ? <ChevronDown /> : <ChevronRight />} Archived ({projects.length})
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
  const root = useRef<HTMLDivElement>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const [width, setWidth] = useState(0);
  const baseId = useId();
  useLayoutEffect(() => {
    const node = root.current;
    if (!node) return;
    const measure = () => setWidth(node.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  // Two 360px flat tiles plus the gap keep all four metrics alongside their controls.
  const columns = width >= 730 ? 2 : 1;
  const close = () => {
    if (expandedId) triggers.current.get(expandedId)?.focus();
    onExpand(null);
  };
  // Cards and detail panels share one keyed sibling list. A row is only
  // placement: reflow must never give a project's focused form a new parent.
  const cells: ReactNode[] = [];
  for (let i = 0; i < rows.length; i += columns) {
    const group = rows.slice(i, i + columns);
    for (const row of group) {
      cells.push(<ProjectCard key={`card-${row.project.id}`} row={row}
        open={expandedId === row.project.id} panelId={`${baseId}-${row.project.id}`}
        buttonRef={button => { if (button) triggers.current.set(row.project.id, button); else triggers.current.delete(row.project.id); }}
        toggle={() => onExpand(expandedId === row.project.id ? null : row.project.id)} onGo={() => onGo(row.project.id)} />);
    }
    group.forEach((row, index) => {
      cells.push(<Details key={`panel-${row.project.id}`} id={`${baseId}-${row.project.id}`}
        row={row} open={expandedId === row.project.id} pointer={`${100 * (index + .5) / columns}%`}
        close={close} onGo={() => onGo(row.project.id)} renderNeeds={renderNeeds} renderPreview={renderPreview} />);
    });
  }
  return <section className="ph-cards-section" aria-label="Projects" ref={root}>
    <SectionHeader className="ph-cards-heading">
      <h2>Projects</h2>
      {!loading || rows.length ? <span className="ph-cards-count">{rows.length}</span> : null}
      <span className="ph-cards-hint">Click a project to peek active tickets</span>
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
        <div className="ph-cards-grid" style={{ "--ph-columns": columns } as CSSProperties}
          onKeyDown={event => { if (expandedId && event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); close(); } }}>
          {cells}
        </div>
        <ArchivedProjects projects={archived} restore={onRestore} />
      </>
    )}
  </section>;
}
