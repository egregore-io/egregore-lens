import { Fragment, useState, type KeyboardEvent, type ReactNode } from "react";
import { AlignLeft, ArrowUpDown, ChevronDown, Pin, Plus, RefreshCw, Search } from "lucide-react";
import { ListEntry } from "@/ui/design/patterns";
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger, IconButton, Popover, PopoverContent, PopoverTrigger, Skeleton,
} from "@/ui/design/primitives";
import { openOverlay } from "@/ui/extensions/host";
import { ArchivedProjects, type ProjectsHomeCardRow } from "./ProjectsHomeCards";
import { ProjectFigure } from "./ProjectFigure";
import { useProjectsRoom, type ProjectsRoomList as Room } from "./projectsRoomStore";
import { waited } from "./projectsToday";
import "./projectsRoomList.css";

export const WORK = { blocked: "blocked", review: "in review", progress: "in progress" } as const;
export const workKinds = Object.keys(WORK) as (keyof typeof WORK)[];

function workLine(row: ProjectsHomeCardRow, now: number) {
  const open = workKinds.flatMap(kind => row[kind] ? [`${row[kind]} ${WORK[kind]}`] : []);
  if (open.length) return open.slice(0, 2).join(", ");
  if (row.todo) return `${row.todo} to do`;
  if (row.blocked == null) return "";
  const quiet = row.lastActivity ? now - row.lastActivity : 0;
  if (quiet >= 86_400_000) return `Quiet for ${waited(quiet)}`;
  return row.backlog ? `${row.backlog} in the backlog` : "No open tickets";
}

const Waiting = ({ count }: { count: number }) =>
  <span className="projects-waiting" aria-label={`${count} waiting for you`}>{count}</span>;

const Figure = ({ row }: { row: ProjectsHomeCardRow }) => <>
  <ProjectFigure id={row.project.id} cover={row.cover} className={row.working ? undefined : "projects-figure-resting"} />
  {!!row.working && <i className="projects-live" />}
</>;

/** Today and the projects: the same list in the rail and in the menu on the page. */
export function ProjectsRoomList({ room, chosen, entry = (_, drawn) => drawn, arrowsChoose = false }: {
  room: Room;
  /** After something was chosen. */
  chosen?(): void;
  /** What the place adds around a project's line. */
  entry?(row: ProjectsHomeCardRow, drawn: ReactNode): ReactNode;
  arrowsChoose?: boolean;
}) {
  const { search, filter, sort, shown, page } = room;
  const choose = (project: string | null) => { room.choose(project); chosen?.(); };
  function keys(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    const entries = [...event.currentTarget.querySelectorAll<HTMLElement>(".lens-list-entry")];
    const at = entries.indexOf(event.target as HTMLElement);
    const next = at < 0 ? undefined : entries[at + (event.key === "ArrowDown" ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    next.focus();
    if (arrowsChoose) next.click();
  }
  return <div className="projects-list">
    <label className="projects-find">
      <Search aria-hidden="true" />
      <input type="search" value={search.query} placeholder="Find a project, repo or agent" aria-label="Filter projects"
        onChange={event => search.set(event.target.value)} onKeyDown={search.keys} />
      <IconButton variant="ghost" size="icon-sm" onClick={search.refresh} disabled={search.refreshing} aria-busy={search.refreshing || undefined}
        title="Read projects, sessions and tickets again" aria-label="Refresh">
        <RefreshCw aria-hidden="true" data-spinning={search.refreshing || undefined} />
      </IconButton>
    </label>
    <nav className="projects-list-entries" aria-label="Projects" data-list-scroll="" onKeyDown={keys}>
      <ListEntry current={!page} onClick={() => choose(null)} title="Today" note={room.sentence}
        mark={<AlignLeft aria-hidden="true" />} badge={room.matters > 0 && <Waiting count={room.matters} />} />
      <div className="projects-list-heading">
        <h2>{filter.value === filter.all ? "Projects" : filter.labels[filter.value]} <span>{room.loading ? "" : shown.length}</span></h2>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton variant="ghost" size="icon-sm" aria-label="Which projects, and in what order" title="Which projects, and in what order">
              <ArrowUpDown aria-hidden="true" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>Show</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={filter.value} onValueChange={filter.choose}>
              {Object.keys(filter.labels).map(key => <DropdownMenuRadioItem key={key} value={key}>
                {filter.labels[key]}<span className="projects-menu-count">{filter.totals[key]}</span>
              </DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuLabel>Order, pinned first</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={sort.value} onValueChange={sort.choose}>
              {Object.keys(sort.labels).map(key => <DropdownMenuRadioItem key={key} value={key}>{sort.labels[key]}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <IconButton variant="ghost" size="icon-sm" aria-label="New project" title="New project"
          onClick={() => { chosen?.(); openOverlay({ kind: "create-project" }); }}><Plus aria-hidden="true" /></IconButton>
      </div>
      {room.loading && !room.any ? <ListLoading /> : !shown.length && room.any ? <p className="projects-none" role="status">
        No project fits{search.query.trim() ? ` “${search.query.trim()}”` : ""}.
        <Button variant="outline" size="sm" onClick={filter.clear}>Show all</Button>
      </p> : shown.map(row => <Fragment key={row.project.id}>{entry(row, <ListEntry data-project-open={row.project.id}
        current={row.project.id === page} onClick={() => choose(row.project.id)} title={row.project.name} note={workLine(row, room.now)}
        mark={<Figure row={row} />}
        badge={row.needs ? <Waiting count={row.needs} />
          : row.pinned && <Pin className="projects-pinned" role="img" aria-label="Pinned" fill="currentColor" />} />)}</Fragment>)}
      {!!room.archived.length && <ArchivedProjects projects={room.archived} restore={room.restore} />}
      {room.status && <div className="projects-list-status">{room.status}</div>}
    </nav>
  </div>;
}

export const ListLoading = () => <div role="status" className="projects-list-loading">
  <span className="ph-sr-only">Loading projects…</span>
  {[0, 1, 2, 3].map(index => <Skeleton key={index} width="100%" height="3.25rem" radius="md" />)}
</div>;

/** The page's title, which opens the list while the rail does not show it. */
export function ProjectsRoomMenu({ room, title }: { room: Room; title: string }) {
  const [open, setOpen] = useState(false);
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <button type="button" className="projects-title" title="Choose a project">{title}<ChevronDown aria-hidden="true" /></button>
    </PopoverTrigger>
    <PopoverContent align="start" className="projects-title-menu" aria-label="Choose a project">
      <ProjectsRoomList room={room} chosen={() => setOpen(false)} />
    </PopoverContent>
  </Popover>;
}

const FIGURES = 8;

/** The projects in the folded rail: a figure each, its name and numbers on pointing. */
export function ProjectsRoomFigures({ paneId, instead }: { paneId: string; instead: ReactNode }) {
  const room = useProjectsRoom(paneId);
  if (!room) return instead;
  const { shown, page, matters } = room;
  const figure = (id: string | null, title: string, count: number | null | undefined, mark: ReactNode) => {
    const name = `${title}${count ? `, ${count} waiting for you` : ""}`;
    return <button key={id ?? "today"} type="button" className="projects-figure" title={name} aria-label={name}
      aria-current={id === page ? "page" : undefined} onClick={() => room.choose(id)}>
      {mark}{!!count && <small aria-hidden="true">{count}</small>}
    </button>;
  };
  return <section className="lens-ws-section projects-figures" aria-label="Projects">
    {figure(null, `Today: ${room.sentence}`, matters, <AlignLeft aria-hidden="true" />)}
    {shown.slice(0, FIGURES).map(row => figure(row.project.id, [row.project.name, workLine(row, room.now)].filter(Boolean).join(": "),
      row.needs, <Figure row={row} />))}
    {shown.length > FIGURES && <button type="button" className="projects-figure" data-rail-show-all="" title="All projects"
      aria-label={`All projects, ${shown.length}`}>+{shown.length - FIGURES}</button>}
  </section>;
}
