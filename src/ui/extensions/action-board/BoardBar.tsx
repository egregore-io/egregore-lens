import { useRef, type ReactNode } from "react";
import { Archive, CalendarDays, ChevronDown, Columns3, Lightbulb, Eye, List, Milestone, Plus, Search, Sparkles, X } from "lucide-react";
import { RowButton, RowTabs } from "@/ui/design/patterns/settingRows";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from "@/ui/design/primitives";
import { GROUPINGS, useDeferredSearchInput } from "./ActionBoardSurface";
import type { BoardWord } from "@/lib/boardWord";
import { useBoardRailShown } from "./boardRailShown";
import type { ListGrouping } from "./ActionBoardList";
import { LIST_SORTS, type ListSort } from "./actionBoardListModel";
import type { ActionView } from "./actionBoardModel";
import { libraryLanes, libraryScopes, type LibraryStage, type libraryCounts } from "./boardLibraryModel";

const STAGES: Partial<Record<LibraryStage, string>> = { open: "Everything open", ...libraryLanes, blocked: libraryScopes.blocked, done: libraryScopes.done, all: "Everything" };
const NO_GROUPS = "flat";

/** A part of the menu that holds one choice of several. */
function OneOfMany<T extends string>({ label, value, choices, onChange }: {
  label: string; value: T; choices: readonly { id: T; label: string; count?: number }[]; onChange(id: T): void;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>{label}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="board-menu">
        <DropdownMenuRadioGroup value={value} onValueChange={next => onChange(next as T)}>
          {choices.map(choice => (
            <DropdownMenuRadioItem key={choice.id} value={choice.id}><span>{choice.label}</span>{choice.count === undefined ? null : <small>{choice.count}</small>}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** The one line over the board: how to look at it, finding, filtering, a new ticket, and what else can be chosen under View. */
export function BoardBar({ word, view, onView, query, onQuery, filter, chips, projects, project, onProject, scopeName, onClearScope,
  stage, onStage, totals, sort, onSort, grouping, onGroup, ideas, archived, onNew, onAssist, onFirstTrack }: {
  word: BoardWord;
  view: ActionView; onView(view: ActionView): void;
  query: string; onQuery(next: string): void;
  filter: ReactNode; chips: ReactNode;
  /** Absent on a project's own board. */
  projects?: readonly { id: string; name: string }[]; project: string; onProject(id: string): void;
  /** What the board is narrowed to by the list beside it. */
  scopeName: string | null; onClearScope(): void;
  stage: LibraryStage; onStage(stage: LibraryStage): void; totals: ReturnType<typeof libraryCounts>;
  sort: ListSort; onSort(sort: ListSort): void;
  grouping: ListGrouping; onGroup(grouping: ListGrouping): void;
  ideas: number; archived: boolean;
  onNew?(): void; onAssist?(): void;
  /** Only while the project has no track: the line of tracks, which has its own button, does not stand there yet. */
  onFirstTrack?(): void;
}) {
  const [value, find] = useDeferredSearchInput(query, onQuery);
  // On a project's own board nothing of this stands in the rail.
  const inRail = useBoardRailShown() && Boolean(projects);
  const list = view === "list";
  const chosen = useRef<(() => void) | undefined>();
  const calendar = view === "calendar";
  // Under Kanban every stage stands beside the others, and a calendar shows every day.
  const usual: LibraryStage = view === "kanban" || calendar ? "all" : "open";
  const off = view === "ideas" ? "Ideas" : view === "archived" ? "Archived" : null;
  const narrowed = [
    ...(scopeName ? [{ name: scopeName, clear: onClearScope }] : []),
    ...(calendar ? [{ name: "Calendar", clear: () => onView("list") }] : []),
    ...(off ? [{ name: off, clear: () => onView("list") }] : stage !== usual ? [{ name: STAGES[stage]!, clear: () => onStage(usual) }] : []),
  ];
  return (
    <header className="board-bar" role="toolbar" aria-label="Action Board">
      <RowTabs small label="View" value={off || calendar ? undefined : view === "kanban" ? "kanban" : "list"} onChange={onView}
        items={[{ id: "list", label: "List", icon: <List aria-hidden="true" /> }, { id: "kanban", label: "Kanban", icon: <Columns3 aria-hidden="true" /> }]} />
      <label className="board-bar-find">
        <Search aria-hidden="true" />
        <input type="text" aria-label={`Find a ${word}`} placeholder={`Find a ${word}`} value={value} onChange={event => find(event.target.value)}
          onKeyDown={event => { if (event.key === "Escape" && value) { event.preventDefault(); event.stopPropagation(); find(""); } }} />
      </label>
      <div className="board-bar-tools">
        {filter}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <RowButton kind="quiet" className="board-bar-view"><Eye aria-hidden="true" />View</RowButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={6} className="board-menu">
            {projects && !inRail ? <OneOfMany label="Project" value={project} onChange={onProject} choices={[{ id: "", label: "All projects" }, ...projects.map(({ id, name }) => ({ id, label: name }))]} /> : null}
            <OneOfMany label="Show" value={off ? "" as LibraryStage : stage} onChange={onStage}
              choices={(Object.keys(STAGES) as LibraryStage[]).map(id => ({ id, label: STAGES[id]!, count: totals[id] }))} />
            {list ? <OneOfMany label="Group by" value={grouping} onChange={onGroup} choices={[...GROUPINGS, { id: NO_GROUPS as ListGrouping, label: "Nothing" }]} /> : null}
            {list ? <OneOfMany label="Sort by" value={sort} onChange={onSort} choices={(Object.keys(LIST_SORTS) as ListSort[]).map(id => ({ id, label: LIST_SORTS[id] }))} /> : null}
            {projects ? <><DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onView("calendar")}><CalendarDays aria-hidden="true" /><span>Calendar</span></DropdownMenuItem></> : null}
            {inRail ? null : <>{projects ? null : <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={() => onView("ideas")}><Lightbulb aria-hidden="true" /><span>Ideas</span><small>{ideas}</small></DropdownMenuItem>
            {archived ? <DropdownMenuItem onSelect={() => onView("archived")}><Archive aria-hidden="true" /><span>Archived</span></DropdownMenuItem> : null}</>}
          </DropdownMenuContent>
        </DropdownMenu>
        {onNew ? <span className="board-bar-new">
          <RowButton kind="key" onClick={onNew}><Plus aria-hidden="true" />New {word}</RowButton>
          <DropdownMenu>
            <DropdownMenuTrigger asChild><RowButton kind="key" aria-label={`Another way to a new ${word}`} title="Another way"><ChevronDown aria-hidden="true" /></RowButton></DropdownMenuTrigger>
            {/* The field takes the focus, so it comes once the menu has let go of it. */}
            <DropdownMenuContent align="end" sideOffset={6} className="board-menu" onCloseAutoFocus={(event) => {
              const next = chosen.current;
              if (!next) return;
              chosen.current = undefined;
              event.preventDefault();
              next();
            }}>
              <DropdownMenuItem onSelect={() => { chosen.current = onAssist; }}><Sparkles aria-hidden="true" /><span>Describe new {word}s</span></DropdownMenuItem>
              {onFirstTrack ? <DropdownMenuItem onSelect={() => { chosen.current = onFirstTrack; }}><Milestone aria-hidden="true" /><span>Add a track</span></DropdownMenuItem> : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </span> : null}
      </div>
      {narrowed.length || chips ? (
        <div className="board-bar-chips">
          {narrowed.map(({ name, clear }) => <button key={name} type="button" aria-label={`Leave ${name}`} onClick={clear}>{name}<X aria-hidden="true" /></button>)}
          {chips}
        </div>
      ) : null}
    </header>
  );
}
