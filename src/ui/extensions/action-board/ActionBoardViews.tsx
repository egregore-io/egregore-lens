import { useMemo, useState } from "react";
import {
  CalendarDays,
  Check,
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
  OWNER_LABEL,
  SOURCE_LABEL,
  STATUS_LABEL,
  addDays,
  groupActionItems,
  toDateKey,
  type ActionItem,
  type ActionStatus,
} from "./actionBoardModel";
import { Pill, statusDotClass } from "./ActionBoardShared";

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

export function TickTickActionList({
  items,
  selectedId,
  onMove,
  onSelect,
}: {
  items: ActionItem[];
  selectedId: string | null;
  onMove: (id: string, status: ActionStatus) => void;
  onSelect: (id: string) => void;
}) {
  const groups = groupActionItems(items);
  return (
    <div className="lens-board-list-wrap">
      {groups.map((group) => (
        <section key={group.id} className="lens-board-list-group">
          <div className="lens-board-list-group-header">
            <span>{group.label}</span>
            <span className="lens-board-list-group-count">
              {group.items.length}
            </span>
          </div>
          <div className="lens-board-list-group-body">
            {group.items.map((item) => (
              <ActionRow
                key={item.id}
                item={item}
                selected={selectedId === item.id}
                onMove={onMove}
                onSelect={onSelect}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function ActionRow({
  item,
  onMove,
  onSelect,
  selected,
}: {
  item: ActionItem;
  onMove: (id: string, status: ActionStatus) => void;
  onSelect: (id: string) => void;
  selected: boolean;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      className="lens-board-action-row"
      data-selected={selected ? "true" : "false"}
      onClick={() => onSelect(item.id)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") onSelect(item.id);
      }}
    >
      <IconButton
        type="button"
        variant="ghost"
        size="icon-xs"
        className="lens-board-action-check"
        data-done={item.status === "done" ? "true" : "false"}
        title={item.status === "done" ? "Mark todo" : "Mark done"}
        onClick={(event) => {
          event.stopPropagation();
          onMove(item.id, item.status === "done" ? "todo" : "done");
        }}
      >
        <Check className="lens-board-rail-heading-glyph" style={{ width: 12, height: 12 }} />
      </IconButton>
      <div className="lens-board-action-body">
        <div className="lens-board-action-title-row">
          <span
            className="lens-board-action-title"
            data-done={item.status === "done" ? "true" : "false"}
          >
            {item.title}
          </span>
          {item.priority === "high" ? (
            <span className="lens-board-action-priority-bar" />
          ) : null}
          {item.linearKey ? <Pill tone="blue">{item.linearKey}</Pill> : null}
        </div>
        {item.description ? (
          <div className="lens-board-action-desc">
            {item.description}
          </div>
        ) : null}
      </div>
      <div className="lens-board-action-meta">
        {item.project ? (
          <span className="lens-board-action-project">{item.project}</span>
        ) : (
          <span>Inbox</span>
        )}
        {item.owner !== "unassigned" ? (
          <Pill>{OWNER_LABEL[item.owner]}</Pill>
        ) : null}
        {item.source !== "lens" ? (
          <Pill>{SOURCE_LABEL[item.source]}</Pill>
        ) : null}
        {item.status !== "todo" ? (
          <Pill>{STATUS_LABEL[item.status]}</Pill>
        ) : null}
        <span
          className="lens-board-action-due"
          data-overdue={
            item.dueDate && item.dueDate < toDateKey(new Date())
              ? "true"
              : "false"
          }
        >
          {item.dueDate || ""}
        </span>
      </div>
    </div>
  );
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
  const statuses = Object.keys(STATUS_LABEL) as ActionStatus[];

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
                      onClick={() => onSelect(item.id)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ")
                          onSelect(item.id);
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
                            {item.title}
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
                        {item.owner !== "unassigned" ? (
                          <Pill>{OWNER_LABEL[item.owner]}</Pill>
                        ) : null}
                        {item.source !== "lens" ? (
                          <Pill>{SOURCE_LABEL[item.source]}</Pill>
                        ) : null}
                        {item.priority === "high" ? (
                          <Pill tone="amber">High</Pill>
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
                      {item.title}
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
      <span className="u-min-w-0 u-flex-1 u-truncate">{item.title}</span>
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
