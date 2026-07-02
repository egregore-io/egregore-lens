import { useMemo, useState } from "react";
import {
  CalendarDays,
  Circle,
  ClipboardList,
  Link2,
  PanelRightOpen,
  Plus,
} from "lucide-react";
import {
  Button,
  IconButton,
} from "@/ui/design/primitives";
import { cn } from "@/lib/utils";
import {
  PRIORITY_LABEL,
  SOURCE_LABEL,
  STATUS_LABEL,
  KANBAN_STATUSES,
  actionDisplayTitle,
  addDays,
  assigneeLabel,
  toDateKey,
  waitingOnLabel,
  type ActionItem,
  type ActionStatus,
} from "./actionBoardModel";
import type { ProjectMeta } from "@/ui/extensions/host";
import {
  AssigneeAvatar,
  Pill,
  PriorityGlyph,
  StatusRing,
  statusDotClass,
} from "./ActionBoardShared";

export function EmptyActionBoard({
  onCreate,
  onCreateLinear,
}: {
  onCreate: () => void;
  onCreateLinear: () => void;
}) {
  return (
    <div className="lens-board-empty">
      <div className="lens-board-empty-inner">
        <div className="lens-board-empty-icon-wrap">
          <ClipboardList className="lens-board-rail-heading-glyph" style={{ width: 24, height: 24 }} />
        </div>
        <h2 className="lens-board-empty-heading">No action items yet</h2>
        <p className="lens-board-empty-body">
          Start with a manual item or link a Linear issue. This board is local
          and persisted, so it is ready for dogfooding now.
        </p>
        <div className="lens-board-empty-actions">
          <Button size="sm" onClick={onCreate}>
            <Plus className="lens-board-rail-heading-glyph" />
            New action
          </Button>
          <Button variant="outline" size="sm" onClick={onCreateLinear}>
            <Link2 className="lens-board-rail-heading-glyph" />
            Linear item
          </Button>
        </div>
      </div>
    </div>
  );
}

// Linear-style triage list: grouped by STATUS (workflow position), one line
// per action, icon-coded priority and status, full-row hover. Date pressure
// shows as the due cell, not as the grouping axis.
export function TickTickActionList({
  items,
  projects = [],
  selectedId,
  onMove,
  onSelect,
}: {
  items: ActionItem[];
  projects?: ProjectMeta[];
  selectedId: string | null;
  onMove: (id: string, status: ActionStatus) => void;
  onSelect: (id: string) => void;
}) {
  const projectColors = new Map(
    projects.map((project) => [project.name, project.color || null]),
  );
  const groups = STATUS_GROUP_ORDER.map((status) => ({
    status,
    items: items
      .filter((item) => item.status === status)
      .sort(byTriageOrder),
  })).filter((group) => group.items.length > 0);
  return (
    <div className="lens-board-triage">
      {groups.map((group) => (
        <section
          key={group.status}
          className="lens-board-triage-group"
          data-status={group.status}
        >
          <header className="lens-board-triage-head">
            <StatusRing status={group.status} />
            <span className="lens-board-triage-head-label">
              {STATUS_LABEL[group.status]}
            </span>
            <span className="lens-board-triage-head-count">
              {group.items.length}
            </span>
          </header>
          {group.items.map((item) => (
            <TriageRow
              key={item.id}
              item={item}
              projectColor={
                item.project ? (projectColors.get(item.project) ?? null) : null
              }
              selected={selectedId === item.id}
              onMove={onMove}
              onSelect={onSelect}
            />
          ))}
        </section>
      ))}
    </div>
  );
}

const STATUS_GROUP_ORDER: ActionStatus[] = [
  "in_progress",
  "in_review",
  "blocked",
  "todo",
  "backlog",
  "done",
];

const PRIORITY_ORDER = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 } as const;

function byTriageOrder(a: ActionItem, b: ActionItem) {
  const priorityDelta = PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority];
  if (priorityDelta) return priorityDelta;
  return b.updatedAt - a.updatedAt;
}

function TriageRow({
  item,
  onMove,
  onSelect,
  projectColor,
  selected,
}: {
  item: ActionItem;
  onMove: (id: string, status: ActionStatus) => void;
  onSelect: (id: string) => void;
  projectColor: string | null;
  selected: boolean;
}) {
  const waitingOn = waitingOnLabel(item);
  const done = item.status === "done";
  const overdue =
    !done && Boolean(item.dueDate) && item.dueDate < toDateKey(new Date());
  const title = actionDisplayTitle(item);
  return (
    <div
      role="button"
      tabIndex={0}
      className="lens-board-triage-row"
      data-selected={selected ? "true" : "false"}
      data-done={done ? "true" : "false"}
      onClick={() => onSelect(item.id)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") onSelect(item.id);
      }}
    >
      <PriorityGlyph priority={done ? "none" : item.priority} />
      <button
        type="button"
        className="lens-board-triage-status"
        title={done ? "Reopen (move to Todo)" : "Mark done"}
        aria-label={done ? `Reopen ${title}` : `Mark ${title} done`}
        onClick={(event) => {
          event.stopPropagation();
          onMove(item.id, done ? "todo" : "done");
        }}
      >
        <StatusRing status={item.status} />
      </button>
      <span className="lens-board-triage-title">{title}</span>
      {item.linearKey ? (
        <span className="lens-board-triage-key">{item.linearKey}</span>
      ) : null}
      <span className="lens-board-triage-spacer" />
      {waitingOn ? (
        <span className="lens-board-triage-waiting">waiting on {waitingOn}</span>
      ) : null}
      {item.source !== "lens" ? (
        <span className="lens-board-triage-source">{SOURCE_LABEL[item.source]}</span>
      ) : null}
      <span className="lens-board-triage-project" title={item.project || "Inbox"}>
        <span
          className="lens-board-project-dot"
          style={{
            background: item.project
              ? (projectColor ?? "var(--lens-accent)")
              : "var(--lens-text-faint)",
          }}
        />
        {item.project || "Inbox"}
      </span>
      <span className="lens-board-triage-due" data-overdue={overdue ? "true" : "false"}>
        {dueLabel(item.dueDate)}
      </span>
      <AssigneeAvatar id={item.assignee.id} type={item.assignee.type} />
      <span className="lens-board-triage-updated">
        {relativeTimeLabel(item.updatedAt)}
      </span>
    </div>
  );
}

function dueLabel(dueDate: string): string {
  if (!dueDate) return "";
  const today = toDateKey(new Date());
  if (dueDate === today) return "today";
  if (dueDate === toDateKey(addDays(new Date(), 1))) return "tomorrow";
  const date = new Date(`${dueDate}T00:00:00`);
  if (Number.isNaN(date.getTime())) return dueDate;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function relativeTimeLabel(timestamp: number): string {
  const deltaMs = Date.now() - timestamp;
  if (deltaMs < 60_000) return "now";
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function KanbanBoard({
  items,
  onOpenDetail,
  selectedId,
  onMove,
  onSelect,
}: {
  items: ActionItem[];
  onOpenDetail: (id: string) => void;
  selectedId: string | null;
  onMove: (id: string, status: ActionStatus) => void;
  onSelect: (id: string) => void;
}) {
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverStatus, setDragOverStatus] = useState<ActionStatus | null>(
    null,
  );
  const statuses = KANBAN_STATUSES;

  return (
    <div className="lens-board-kanban-scroll">
      <div className="lens-board-kanban-grid">
        {statuses.map((status) => {
          const columnItems = items.filter((item) => item.status === status);
          return (
            <section
              key={status}
              className="lens-board-kanban-col"
              data-drag-over={dragOverStatus === status ? "true" : "false"}
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setDragOverStatus(status);
              }}
              onDragLeave={(event) => {
                if (
                  event.currentTarget.contains(
                    event.relatedTarget as Node | null,
                  )
                )
                  return;
                setDragOverStatus((current) =>
                  current === status ? null : current,
                );
              }}
              onDrop={(event) => {
                event.preventDefault();
                const droppedId =
                  draggedId || event.dataTransfer.getData("text/plain");
                if (droppedId) {
                  onMove(droppedId, status);
                  onSelect(droppedId);
                }
                setDraggedId(null);
                setDragOverStatus(null);
              }}
            >
              <div className="lens-board-kanban-col-header">
                <h2 className="lens-board-kanban-col-title">
                  {STATUS_LABEL[status]}
                </h2>
                <span className="lens-board-kanban-col-count">
                  {columnItems.length}
                </span>
              </div>
              <div className="lens-board-kanban-col-body">
                {columnItems.length === 0 ? (
                  <div className="lens-board-kanban-empty">
                    Drop actions here
                  </div>
                ) : (
                  columnItems.map((item) => (
                    <div
                      key={item.id}
                      role="button"
                      tabIndex={0}
                      draggable
                      className="lens-board-kanban-card"
                      data-selected={selectedId === item.id ? "true" : "false"}
                      data-dragging={draggedId === item.id ? "true" : "false"}
                      onClick={() => onOpenDetail(item.id)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ")
                          onOpenDetail(item.id);
                      }}
                      onDragStart={(event) => {
                        setDraggedId(item.id);
                        event.dataTransfer.effectAllowed = "move";
                        event.dataTransfer.setData("text/plain", item.id);
                      }}
                      onDragEnd={() => {
                        setDraggedId(null);
                        setDragOverStatus(null);
                      }}
                    >
                      <div className="lens-board-kanban-card-top">
                        <span
                          className={cn(
                            "lens-board-status-dot u-shrink-0",
                            statusDotClass(item.status),
                          )}
                          style={{ width: 8, height: 8, marginTop: 6 }}
                        />
                        <div className="u-min-w-0 u-flex-1">
                          <div className="lens-board-kanban-card-title">
                            {actionDisplayTitle(item)}
                          </div>
                          <div className="lens-board-kanban-card-desc">
                            {item.description ||
                              item.project ||
                              "No description"}
                          </div>
                        </div>
                        <IconButton
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="lens-board-kanban-card-open-btn"
                          title="Open action detail"
                          aria-label="Open action detail"
                          onClick={(event) => {
                            event.stopPropagation();
                            onOpenDetail(item.id);
                          }}
                        >
                          <PanelRightOpen className="lens-board-rail-heading-glyph" />
                        </IconButton>
                      </div>
                      <div className="lens-board-kanban-card-pills">
                        {waitingOnLabel(item) ? (
                          <Pill tone="amber">waiting on {waitingOnLabel(item)}</Pill>
                        ) : null}
                        {item.priority !== "none" && item.priority !== "medium" ? (
                          <Pill
                            tone={
                              item.priority === "urgent"
                                ? "red"
                                : item.priority === "high"
                                  ? "amber"
                                  : "default"
                            }
                          >
                            {PRIORITY_LABEL[item.priority]}
                          </Pill>
                        ) : null}
                        {assigneeLabel(item.assignee) ? (
                          <Pill>{assigneeLabel(item.assignee)}</Pill>
                        ) : null}
                        {item.source !== "lens" ? (
                          <Pill>{SOURCE_LABEL[item.source]}</Pill>
                        ) : null}
                        {item.linearKey ? (
                          <Pill tone="blue">{item.linearKey}</Pill>
                        ) : null}
                      </div>
                      <div className="lens-board-kanban-card-status-track">
                        {statuses.map((nextStatus) => (
                          <Button
                            key={nextStatus}
                            type="button"
                            variant="ghost"
                            size="xs"
                            className="lens-board-kanban-card-status-pip"
                            data-active={nextStatus === item.status ? "true" : "false"}
                            title={`Move to ${STATUS_LABEL[nextStatus]}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              onMove(item.id, nextStatus);
                            }}
                          />
                        ))}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

export function CalendarProjection({
  items,
  onSelect,
  selectedId,
}: {
  items: ActionItem[];
  onSelect: (id: string) => void;
  selectedId: string | null;
}) {
  const todayKey = toDateKey(new Date());
  const { cells, monthLabel, weekdayLabels } = useMemo(() => {
    const today = new Date();
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const gridStart = addDays(monthStart, -monthStart.getDay());
    return {
      monthLabel: monthStart.toLocaleDateString(undefined, {
        month: "long",
        year: "numeric",
      }),
      weekdayLabels: Array.from({ length: 7 }, (_, index) =>
        addDays(gridStart, index).toLocaleDateString(undefined, {
          weekday: "short",
        }),
      ),
      cells: Array.from({ length: 42 }, (_, index) => {
        const date = addDays(gridStart, index);
        const key = toDateKey(date);
        return {
          date,
          key,
          inMonth: date.getMonth() === monthStart.getMonth(),
          items: items.filter((item) => actionCalendarKey(item) === key),
        };
      }),
    };
  }, [items]);

  const scheduledCount = cells.reduce(
    (count, cell) => count + cell.items.length,
    0,
  );
  const unscheduled = items.filter((item) => !actionCalendarKey(item));

  return (
    <div className="lens-board-cal-scroll">
      <div className="lens-board-cal-grid">
        <section className="lens-board-cal-main">
          <div className="lens-board-cal-header">
            <CalendarDays className="lens-board-cal-header-glyph" />
            <h2 className="lens-board-cal-month-title">{monthLabel}</h2>
            <span className="lens-board-cal-scheduled-count">
              {scheduledCount} scheduled
            </span>
          </div>
          <div className="lens-board-cal-weekdays">
            {weekdayLabels.map((label) => (
              <div
                key={label}
                className="lens-board-cal-weekday"
              >
                {label}
              </div>
            ))}
          </div>
          <div className="lens-board-cal-cells">
            {cells.map((cell) => (
              <div
                key={cell.key}
                className="lens-board-cal-cell"
                data-in-month={cell.inMonth ? "true" : "false"}
                data-today={cell.key === todayKey ? "true" : "false"}
              >
                <div className="lens-board-cal-day-row">
                  <span
                    className="lens-board-cal-day-badge"
                    data-today={cell.key === todayKey ? "true" : "false"}
                  >
                    {cell.date.getDate()}
                  </span>
                  {cell.items.length > 0 ? (
                    <span className="lens-board-cal-cell-count">
                      {cell.items.length}
                    </span>
                  ) : null}
                </div>
                <div className="lens-board-cal-items">
                  {cell.items.slice(0, 4).map((item) => (
                    <CalendarItem
                      key={item.id}
                      item={item}
                      selected={selectedId === item.id}
                      onSelect={onSelect}
                    />
                  ))}
                  {cell.items.length > 4 ? (
                    <div className="lens-board-cal-overflow">
                      +{cell.items.length - 4} more
                    </div>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="lens-board-cal-sidebar">
          <div className="lens-board-cal-sidebar-header">
            <div className="lens-board-cal-sidebar-title">Unscheduled</div>
            <div className="lens-board-cal-sidebar-sub">
              {unscheduled.length} without a date
            </div>
          </div>
          <div className="lens-board-cal-sidebar-scroll">
            {unscheduled.length === 0 ? (
              <div className="lens-board-cal-sidebar-empty">
                Everything has a date.
              </div>
            ) : (
              <div className="lens-board-cal-sidebar-items">
                {unscheduled.map((item) => (
                  <Button
                    key={item.id}
                    type="button"
                    variant="ghost"
                    className="lens-board-cal-unscheduled-item"
                    data-selected={selectedId === item.id ? "true" : "false"}
                    onClick={() => onSelect(item.id)}
                  >
                    <Circle className="lens-board-cal-unscheduled-icon" />
                    <span className="u-min-w-0 u-flex-1 u-truncate">
                      {actionDisplayTitle(item)}
                    </span>
                    <span
                      className={cn(
                        "lens-board-status-dot u-shrink-0",
                        statusDotClass(item.status),
                      )}
                      style={{ width: 8, height: 8 }}
                    />
                  </Button>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

function actionCalendarKey(item: ActionItem) {
  if (item.scheduledStart) return item.scheduledStart.slice(0, 10);
  if (item.dueDate) return item.dueDate;
  return "";
}

function CalendarItem({
  item,
  onSelect,
  selected,
}: {
  item: ActionItem;
  onSelect: (id: string) => void;
  selected: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      className="lens-board-cal-item"
      data-selected={selected ? "true" : "false"}
      onClick={() => onSelect(item.id)}
    >
      <span
        className={cn(
          "lens-board-status-dot u-shrink-0",
          statusDotClass(item.status),
        )}
        style={{ width: 6, height: 6 }}
      />
      <span className="u-min-w-0 u-flex-1 u-truncate">
        {actionDisplayTitle(item)}
      </span>
      {item.scheduledStart ? (
        <span className="lens-board-cal-item-time">
          {timeLabel(item.scheduledStart)}
        </span>
      ) : null}
    </Button>
  );
}

function timeLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}
