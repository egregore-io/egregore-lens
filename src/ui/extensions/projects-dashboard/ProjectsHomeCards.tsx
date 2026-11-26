import {
  useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode,
} from "react";
import {
  ArrowUpRight, Ban, ChevronDown, ChevronRight, CircleAlert, Eye, RotateCcw, UserRound, UserRoundPlus, X,
} from "lucide-react";
import {
  createExtensionStorage, flushExtensionStorage, projectIconForValue, surfaceUserActionError, type ProjectMeta,
} from "@/ui/extensions/host";
import { EmptyState, PanelSurface, Pill, PillGroup, Row, SectionHeader } from "@/ui/design/patterns";
import { Button, IconButton, Surface } from "@/ui/design/primitives";
import { ProjectCount } from "./ProjectIndicators";
import "./ProjectsHomeCards.css";

const STYLE_NAMES = { A: "flat tile", B: "compact row", C: "tall card with an activity line" } as const;
type CardStyle = keyof typeof STYLE_NAMES;
const styles = Object.keys(STYLE_NAMES) as CardStyle[];
const storage = createExtensionStorage("projects-dashboard");
const styleKey = "home:card-style:v1";

function readStyle(): CardStyle {
  const value = storage.readJson<unknown>(styleKey, null);
  return value === "B" || value === "C" ? value : "A";
}

export function useProjectsHomeCardStyle() {
  const [style, setStyle] = useState(readStyle);
  useEffect(() => storage.subscribe(styleKey, () => setStyle(readStyle())), []);
  const change = (value: CardStyle) => {
    setStyle(value);
    try {
      storage.writeJson(styleKey, value);
      flushExtensionStorage();
    } catch {
      // If this window cannot persist preferences, the choice lasts for this visit.
    }
  };
  return [style, change] as const;
}

export function ProjectsHomeCardStyles({ style, onChange }: { style: CardStyle; onChange(value: CardStyle): void }) {
  return <PillGroup className="ph-card-styles" role="group" aria-label="Card style">
    {styles.map(value => {
      const label = `Card style ${value} · ${STYLE_NAMES[value]}`;
      return <Pill key={value} active={style === value}>
        <Button size="xs" variant="ghost" aria-label={label} title={label} aria-pressed={style === value}
          onClick={() => onChange(value)}>{value}</Button>
      </Pill>;
    })}
  </PillGroup>;
}

export type ProjectsHomeCardRow = {
  project: ProjectMeta;
  working: number | null;
  needs: number | null;
  blocked: number | null;
  review: number | null;
  manager: ReactNode;
  activityTimes?: readonly number[];
};

export function ProjectsHomeProjectMark({ project, working }: { project: Pick<ProjectMeta, "id" | "name" | "icon" | "color">; working?: number | null }) {
  const Icon = project.icon ? projectIconForValue(project.icon) : null;
  return <span className="ph-card-mark" aria-hidden="true" style={{ color: project.color || undefined }}>
    {Icon ? <Icon /> : Array.from(project.name.trim()).slice(0, 2).join("").toUpperCase()}
    {working != null && <i data-working={working > 0} />}
  </span>;
}

function ActivityLine({ times }: { times?: readonly number[] }) {
  if (!times) return <EmptyState className="ph-card-no-activity">Activity unavailable</EmptyState>;
  const hour = 3_600_000;
  const latest = Math.floor(Date.now() / hour);
  const buckets = new Array<number>(24).fill(0);
  for (const time of times) {
    const index = 23 - (latest - Math.floor(time / hour));
    if (index >= 0 && index < 24) buckets[index]++;
  }
  const scale = 20 / Math.max(1, ...buckets);
  const points = buckets.map((count, i) => `${i * 4},${22 - count * scale}`).join(" ");
  return <svg className="ph-card-spark" viewBox="0 0 92 24" preserveAspectRatio="none" role="img" aria-label="Project activity, last 24 hours, from up to 100 recent events">
    <title>Activity in the last 24 hours, from up to 100 recent events</title>
    <polyline vectorEffect="non-scaling-stroke" points={points} />
  </svg>;
}

type CardsProps = {
  style: CardStyle;
  rows: readonly ProjectsHomeCardRow[];
  archived: readonly ProjectMeta[];
  expandedId: string | null;
  onExpand(id: string | null): void;
  onGo(projectId: string): void;
  onRestore(project: ProjectMeta): Promise<unknown> | void;
  renderNeeds(projectId: string): ReactNode;
};

function ProjectCard({ row, style, open, panelId, toggle, onGo, buttonRef }: {
  row: ProjectsHomeCardRow; style: CardStyle; open: boolean; panelId: string;
  toggle(): void; onGo(): void; buttonRef(button: HTMLButtonElement | null): void;
}) {
  const { project, working, needs, blocked, review, manager, activityTimes } = row;
  return <Surface role="article" className="ph-project-card" data-open={open} data-quiet={working === 0}>
    <Button className="ph-card-toggle" variant="ghost" ref={buttonRef}
      aria-label={project.name} aria-expanded={open} aria-controls={open ? panelId : undefined}
      onClick={toggle}>
      <ProjectsHomeProjectMark project={project} working={working} />
      <span className="ph-card-name" title={project.name}>{project.name}</span>
      {style === "C" && <ActivityLine times={activityTimes} />}
      <span className="ph-card-numbers">
        <ProjectCount className="ph-card-metric" value={working} label={working === 1 ? "agent working" : "agents working"} Icon={UserRound} tone="working" />
        <ProjectCount className="ph-card-metric" value={needs} label="need action" Icon={CircleAlert} tone="needs" />
        <ProjectCount className="ph-card-metric" value={blocked} label="blocked" Icon={Ban} tone="blocked" />
        <ProjectCount className="ph-card-metric" value={review} label="in review" Icon={Eye} tone="review" />
      </span>
    </Button>
    <div className="ph-card-actions">
      {manager ?? <IconButton size="icon-xs" variant="outline" className="ph-card-assign" onClick={onGo}
        aria-label={`Open ${project.name} to assign a project manager`} title="Open project to assign a project manager">
        <UserRoundPlus aria-hidden="true" />
      </IconButton>}
      <IconButton className="ph-card-icon" size="icon-sm" variant="ghost" aria-label={`Go to ${project.name}`} title="Go to project"
        onClick={onGo}><ArrowUpRight /></IconButton>
    </div>
  </Surface>;
}

function Details({ id, row, open, pointer, onGo, close, renderNeeds }: {
  id: string; row: ProjectsHomeCardRow; open: boolean; pointer: string;
  onGo(): void; close(): void; renderNeeds: CardsProps["renderNeeds"];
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

export function ProjectsHomeCards({ rows, archived, style, expandedId, onExpand, onGo, onRestore, renderNeeds }: CardsProps) {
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
  const columns = style === "A" ? (width >= 730 ? 2 : 1)
    : style === "C" && width > 400 ? (width > 940 ? 4 : 2) : 1;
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
      cells.push(<ProjectCard key={`card-${row.project.id}`} row={row} style={style}
        open={expandedId === row.project.id} panelId={`${baseId}-${row.project.id}`}
        buttonRef={button => { if (button) triggers.current.set(row.project.id, button); else triggers.current.delete(row.project.id); }}
        toggle={() => onExpand(expandedId === row.project.id ? null : row.project.id)} onGo={() => onGo(row.project.id)} />);
    }
    group.forEach((row, index) => {
      cells.push(<Details key={`panel-${row.project.id}`} id={`${baseId}-${row.project.id}`}
        row={row} open={expandedId === row.project.id} pointer={style === "B" ? "26px" : `${100 * (index + .5) / columns}%`}
        close={close} onGo={() => onGo(row.project.id)} renderNeeds={renderNeeds} />);
    });
  }
  return <section className="ph-cards-section" aria-label="Projects" ref={root}>
    <SectionHeader><h2>Projects</h2></SectionHeader>
    <div className="ph-cards-grid" data-style={style} style={{ "--ph-columns": columns } as CSSProperties}
      onKeyDown={event => { if (expandedId && event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); close(); } }}>
      {cells}
    </div>
    <ArchivedProjects projects={archived} restore={onRestore} />
  </section>;
}
