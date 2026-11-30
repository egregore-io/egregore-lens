import { memo, useCallback, useId, useMemo, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Button, Meter, Tooltip, TooltipProvider } from "@/ui/design/primitives";
import { useNavigation } from "@/ui/extensions/host";
import type { ActionTrack } from "@/runtime/types/projects";
import type { ActionFilter, ActionItem, ActionStatus } from "./actionBoardModel";
import {
  buildProjectsOutline,
  type OutlineCounts,
  type OutlineLooseGroup,
  type OutlineProjectGroup,
  type OutlineTaskGroup,
  type ProjectsOutlineProject,
} from "./actionBoardProjectsOutline";
import { useActionBoardProjects, useProjectsViewPrefs } from "./actionBoardProjectsSource";
import type { ActionBoardTracks } from "./actionBoardStore";
import { openActionBoardRailSurface } from "./ActionBoardRail";
import { backendRefusalText } from "./actionBoardStore";
import { BoardGestureRefused, NO_DONE_COLUMN, itemScope, reportBoardGesture, useActionColumnScopes, type BoardIntent } from "./actionBoardColumns";
import { TriageRow } from "./ActionBoardViews";

// The id the board registers under (register.ts); "Open project" goes back
// to this extension's board surface, as the rail's project entries do.
const ACTION_BOARD_EXTENSION_ID = "lens.action-board";

// The list view's own row. Memoised: items keep their identity across store
// reads (C38), and the callbacks are the surface's stable ones, so a change
// re-renders only the rows it touches.
const OutlineRow = memo(TriageRow);

type OutlineContext = {
  collapsed: ReadonlySet<string>;
  filtering: boolean;
  projectColors: ReadonlyMap<string, string | null>;
  selectedId: string | null;
  onToggle: (key: string) => void;
  onMove: (id: string, status: ActionStatus | null | BoardGestureRefused, intent: BoardIntent) => void;
  onSelect: (id: string) => void;
};

function countsText({ open, done, total }: OutlineCounts) {
  return `${open} open · ${done} done · ${total} total`;
}

function emptyNote(filtering: boolean, what: "project" | "track") {
  return filtering ? "No matching tasks." : `No tasks in this ${what} yet.`;
}

/**
 * The Projects view: one outline over every project, project then track then
 * task, from the store's items and track cache and the app's projects (host
 * door). Collapse state, archived tracks and the empty-groups choice are
 * view state (actionBoardProjectsSource), never task data.
 */
export function ActionBoardProjectsView({
  items,
  tracks,
  tracksStatus,
  filter,
  search,
  selectedId,
  onMove,
  onSelect,
  onOpenProject,
}: {
  items: readonly ActionItem[];
  tracks: readonly ActionTrack[];
  tracksStatus: ActionBoardTracks["status"];
  filter: ActionFilter;
  search: string;
  selectedId: string | null;
  /** A move (the outline's Mark done, Reopen) with the row's displayed intent; a refusal rejects. */
  onMove: (id: string, status: ActionStatus, intent: BoardIntent) => void | Promise<void>;
  onSelect: (id: string) => void;
  onOpenProject?: (project: ProjectsOutlineProject) => void;
}) {
  const navigation = useNavigation();
  // Every scope it shows is read, so a row's "done" is its board's done-kind column.
  useActionColumnScopes(items.map(itemScope));
  const { projects, status } = useActionBoardProjects();
  const [prefs, updatePrefs] = useProjectsViewPrefs();
  const collapsed = useMemo(() => new Set(prefs.collapsed), [prefs.collapsed]);
  const showArchived = useMemo(() => new Set(prefs.showArchived), [prefs.showArchived]);
  const filtering = filter !== "all" || search.trim() !== "";
  // Empty groups show by default, except while a filter or search narrows
  // the tasks; the user's own choice wins either way.
  const showEmpty = prefs.showEmpty ?? !filtering;

  const outline = useMemo(
    () => buildProjectsOutline({ items, projects, tracks, filter, search, showArchived, showEmpty }),
    [filter, items, projects, search, showArchived, showEmpty, tracks],
  );
  const projectColors = useMemo(
    () => new Map(projects.map((project) => [project.name, project.color || null] as const)),
    [projects],
  );

  const onToggle = useCallback(
    (key: string) =>
      updatePrefs((current) => ({
        ...current,
        collapsed: current.collapsed.includes(key)
          ? current.collapsed.filter((entry) => entry !== key)
          : [...current.collapsed, key],
      })),
    [updatePrefs],
  );
  const onToggleArchived = useCallback(
    (projectId: string) =>
      updatePrefs((current) => ({
        ...current,
        showArchived: current.showArchived.includes(projectId)
          ? current.showArchived.filter((entry) => entry !== projectId)
          : [...current.showArchived, projectId],
      })),
    [updatePrefs],
  );
  // The project's own board, exactly as its rail entry opens it.
  const openProject = useCallback(
    (project: ProjectsOutlineProject) => {
      if (onOpenProject) {
        onOpenProject(project);
        return;
      }
      openActionBoardRailSurface({
        extensionId: ACTION_BOARD_EXTENSION_ID,
        navigate: (ref) => navigation.to(ref),
        params: { filter: "all", project: project.name, projectId: project.id, q: "", view: "list" },
      });
    },
    [navigation, onOpenProject],
  );

  // A row's move goes through the surface's dispatch; its refusal is said
  // here (only while the row's intent is current), never swallowed.
  const [moveError, setMoveError] = useState<string | null>(null);
  const move = useCallback(
    (id: string, status: ActionStatus | null | BoardGestureRefused, intent: BoardIntent) => {
      setMoveError(null);
      const pending = status instanceof BoardGestureRefused
        ? Promise.reject(status)
        : status === null
        ? Promise.reject(new BoardGestureRefused(NO_DONE_COLUMN, false))
        : Promise.resolve(onMove(id, status, intent));
      reportBoardGesture(intent, pending, setMoveError, backendRefusalText);
    },
    [onMove],
  );
  const ctx = useMemo<OutlineContext>(
    () => ({ collapsed, filtering, projectColors, selectedId, onToggle, onMove: move, onSelect }),
    [collapsed, filtering, move, onSelect, onToggle, projectColors, selectedId],
  );
  const nothing = outline.projects.length === 0 && outline.noProject === null;

  return (
    <TooltipProvider>
      <section className="lens-board-outline" aria-label="Projects outline">
        {moveError ? <p className="lens-board-columns-error" role="alert">{moveError}</p> : null}
        <div className="lens-board-outline-toolbar">
          <Button
            variant="ghost"
            size="xs"
            aria-pressed={!showEmpty}
            onClick={() => updatePrefs((current) => ({ ...current, showEmpty: !showEmpty }))}
          >
            Hide empty projects
          </Button>
          {status.state === "loading" ? (
            <p className="lens-board-track-note" role="status">
              Loading projects…
            </p>
          ) : null}
          {status.state === "stale" ? (
            <p className="lens-board-track-note" role="alert">
              Could not refresh projects ({status.error}). Showing the last loaded projects.
            </p>
          ) : null}
          {status.state === "unavailable" ? (
            <p className="lens-board-track-note" data-tone="error" role="alert">
              Projects are not available in this window.
            </p>
          ) : null}
          {tracksStatus.state === "unavailable" ? (
            <p className="lens-board-track-note" data-tone="error" role="alert">
              Tracks are not available in this window.
            </p>
          ) : null}
          {tracksStatus.state === "stale" ? (
            <p className="lens-board-track-note" role="alert">
              Could not refresh tracks ({tracksStatus.error}). Showing the last loaded tracks.
            </p>
          ) : null}
        </div>
        {outline.projects.map((group) => (
          <ProjectSection
            key={group.key}
            ctx={ctx}
            group={group}
            onOpen={openProject}
            onToggleArchived={onToggleArchived}
          />
        ))}
        {outline.noProject ? <LooseSection ctx={ctx} group={outline.noProject} /> : null}
        {nothing ? (
          <p className="lens-board-outline-note lens-board-outline-empty">
            {filtering ? "No tasks match." : "No projects or tasks yet."}
          </p>
        ) : null}
      </section>
    </TooltipProvider>
  );
}

function GroupToggle({
  bodyId,
  expanded,
  onToggle,
  children,
}: {
  bodyId: string;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="lens-board-outline-toggle"
      aria-expanded={expanded}
      aria-controls={bodyId}
      onClick={onToggle}
    >
      <ChevronRight className="lens-board-outline-chevron" aria-hidden="true" />
      {children}
    </button>
  );
}

function OutlineRows({ ctx, items }: { ctx: OutlineContext; items: readonly ActionItem[] }) {
  return (
    <div className="lens-board-outline-rows">
      {items.map((item) => (
        <OutlineRow
          key={item.id}
          item={item}
          projectColor={item.project ? (ctx.projectColors.get(item.project) ?? null) : null}
          selected={ctx.selectedId === item.id}
          onMove={ctx.onMove}
          onSelect={ctx.onSelect}
        />
      ))}
    </div>
  );
}

function ProjectSection({
  ctx,
  group,
  onOpen,
  onToggleArchived,
}: {
  ctx: OutlineContext;
  group: OutlineProjectGroup;
  onOpen: (project: ProjectsOutlineProject) => void;
  onToggleArchived: (projectId: string) => void;
}) {
  const id = useId();
  const headingId = `${id}-heading`;
  const bodyId = `${id}-body`;
  const expanded = !ctx.collapsed.has(group.key);
  const { counts, project } = group;
  return (
    <section className="lens-board-outline-project" role="group" aria-labelledby={headingId}>
      <div className="lens-board-outline-project-head">
        <h2 className="lens-board-outline-heading" id={headingId}>
          <GroupToggle bodyId={bodyId} expanded={expanded} onToggle={() => ctx.onToggle(group.key)}>
            <span
              className="lens-board-project-dot"
              aria-hidden="true"
              style={{ background: project.color || "var(--lens-accent)" }}
            />
            <span className="lens-board-outline-name">{project.name}</span>
          </GroupToggle>
        </h2>
        <span className="lens-board-outline-counts">{countsText(counts)}</span>
        <Meter
          className="lens-board-outline-meter"
          label={`${project.name} progress`}
          value={counts.done}
          max={counts.total}
          warnAt={2}
        />
        <span className="lens-board-outline-actions">
          {group.archivedTracks > 0 && !group.empty ? (
            <Button
              variant="ghost"
              size="xs"
              aria-pressed={group.showArchived}
              onClick={() => onToggleArchived(project.id)}
            >
              Show archived tracks ({group.archivedTracks})
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="xs"
            aria-label={`Open project ${project.name}`}
            onClick={() => onOpen(project)}
          >
            Open project
          </Button>
        </span>
      </div>
      <div id={bodyId} className="lens-board-outline-body" hidden={!expanded}>
        {!expanded ? null : group.empty ? (
          <p className="lens-board-outline-note">{emptyNote(group.empty === "filtered", "project")}</p>
        ) : (
          group.groups.map((taskGroup) => <TrackSection key={taskGroup.key} ctx={ctx} group={taskGroup} />)
        )}
      </div>
    </section>
  );
}

function TrackSection({ ctx, group }: { ctx: OutlineContext; group: OutlineTaskGroup }) {
  const id = useId();
  const headingId = `${id}-heading`;
  const bodyId = `${id}-body`;
  const expanded = !ctx.collapsed.has(group.key);
  const { counts, track } = group;
  const name = track ? (track.state === "archived" ? `${track.name} (archived)` : track.name) : "No track";
  return (
    <section className="lens-board-outline-track" role="group" aria-labelledby={headingId}>
      <div className="lens-board-outline-track-head">
        <h3 className="lens-board-outline-heading" id={headingId}>
          <GroupToggle bodyId={bodyId} expanded={expanded} onToggle={() => ctx.onToggle(group.key)}>
            {track ? (
              <>
                <span className="lens-board-track-alias">{track.ref}</span>{" "}
              </>
            ) : null}
            <span className="lens-board-outline-name">{name}</span>
          </GroupToggle>
        </h3>
        {track?.summary ? (
          <Tooltip label={<span className="lens-board-outline-tooltip">{track.summary}</span>}>
            {/* Focusable so the full summary is reachable from the keyboard too. */}
            <span className="lens-board-outline-summary" tabIndex={0}>
              {track.summary}
            </span>
          </Tooltip>
        ) : null}
        <span className="lens-board-outline-counts">
          {counts.done} / {counts.total} done
        </span>
        <Meter
          className="lens-board-outline-meter"
          label={`${name} progress`}
          value={counts.done}
          max={counts.total}
          warnAt={2}
        />
      </div>
      <div id={bodyId} className="lens-board-outline-body" hidden={!expanded}>
        {!expanded ? null : group.items.length > 0 ? (
          <OutlineRows ctx={ctx} items={group.items} />
        ) : (
          <p className="lens-board-outline-note">{emptyNote(ctx.filtering, "track")}</p>
        )}
      </div>
    </section>
  );
}

function LooseSection({ ctx, group }: { ctx: OutlineContext; group: OutlineLooseGroup }) {
  const id = useId();
  const headingId = `${id}-heading`;
  const bodyId = `${id}-body`;
  const expanded = !ctx.collapsed.has(group.key);
  return (
    <section className="lens-board-outline-project" role="group" aria-labelledby={headingId}>
      <div className="lens-board-outline-project-head">
        <h2 className="lens-board-outline-heading" id={headingId}>
          <GroupToggle bodyId={bodyId} expanded={expanded} onToggle={() => ctx.onToggle(group.key)}>
            <span
              className="lens-board-project-dot"
              aria-hidden="true"
              style={{ background: "var(--lens-text-faint)" }}
            />
            <span className="lens-board-outline-name">No project</span>
          </GroupToggle>
        </h2>
        <span className="lens-board-outline-counts">{countsText(group.counts)}</span>
        <Meter
          className="lens-board-outline-meter"
          label="No project progress"
          value={group.counts.done}
          max={group.counts.total}
          warnAt={2}
        />
      </div>
      <div id={bodyId} className="lens-board-outline-body" hidden={!expanded}>
        {expanded ? <OutlineRows ctx={ctx} items={group.items} /> : null}
      </div>
    </section>
  );
}
