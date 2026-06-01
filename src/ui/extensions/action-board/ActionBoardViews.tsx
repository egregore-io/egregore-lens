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
    <div className="flex min-h-[28rem] items-center justify-center p-8">
      <div className="max-w-sm text-center">
        <div className="mx-auto flex size-12 items-center justify-center rounded-lg bg-[var(--lens-surface-muted)] text-muted-foreground">
          <ClipboardList className="size-6" />
        </div>
        <h2 className="mt-4 text-lg font-semibold">No action items yet</h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          Start with a manual item or link a Linear issue. This board is local
          and persisted, so it is ready for dogfooding now.
        </p>
        <div className="mt-5 flex justify-center gap-2">
          <Button size="sm" onClick={onCreate}>
            <Plus className="size-4" />
            New action
          </Button>
          <Button variant="outline" size="sm" onClick={onCreateLinear}>
            <Link2 className="size-4" />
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
    <div className="px-5 py-3">
      {groups.map((group) => (
        <section key={group.id} className="mb-4">
          <div className="mb-1 flex h-8 items-center gap-2 text-sm font-semibold">
            <span>{group.label}</span>
            <span className="text-xs font-normal text-muted-foreground">
              {group.items.length}
            </span>
          </div>
          <div className="overflow-hidden border-t border-border/70">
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
      className={cn(
        "group grid min-h-10 cursor-default grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-2 border-b border-border/70 px-2 text-left outline-none hover:bg-[var(--lens-surface-control-hover)]",
        selected ? "bg-[var(--lens-surface-selected)]" : "",
      )}
      onClick={() => onSelect(item.id)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") onSelect(item.id);
      }}
    >
      <IconButton
        type="button"
        variant="ghost"
        size="icon-xs"
        className={cn(
          "flex size-4 items-center justify-center rounded border",
          item.status === "done"
            ? "border-emerald-400 bg-emerald-400 text-black"
            : "border-muted-foreground/70 text-transparent hover:border-foreground",
        )}
        title={item.status === "done" ? "Mark todo" : "Mark done"}
        onClick={(event) => {
          event.stopPropagation();
          onMove(item.id, item.status === "done" ? "todo" : "done");
        }}
      >
        <Check className="size-3" />
      </IconButton>
      <div className="min-w-0 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "truncate text-sm",
              item.status === "done"
                ? "text-muted-foreground line-through"
                : "text-foreground",
            )}
          >
            {item.title}
          </span>
          {item.priority === "high" ? (
            <span className="h-5 border-l-2 border-red-500" />
          ) : null}
          {item.linearKey ? <Pill tone="blue">{item.linearKey}</Pill> : null}
        </div>
        {item.description ? (
          <div className="mt-0.5 truncate text-xs text-muted-foreground">
            {item.description}
          </div>
        ) : null}
      </div>
      <div className="hidden items-center gap-2 text-xs text-muted-foreground md:flex">
        {item.project ? (
          <span className="max-w-28 truncate">{item.project}</span>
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
          className={cn(
            item.dueDate && item.dueDate < toDateKey(new Date())
              ? "text-red-400"
              : "",
          )}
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
    <div className="h-full overflow-auto p-5">
      <div className="grid min-w-[44rem] gap-3 md:grid-cols-2 2xl:grid-cols-4">
        {statuses.map((status) => {
          const columnItems = items.filter((item) => item.status === status);
          return (
            <section
              key={status}
              className={cn(
                "min-h-96 rounded-md border border-border/80 bg-[var(--lens-surface-panel)] transition-colors",
                dragOverStatus === status
                  ? "border-sky-400/60 bg-sky-400/5"
                  : "",
              )}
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
              <div className="flex items-center gap-2 border-b border-border/80 px-3 py-2">
                <h2 className="text-sm font-semibold">
                  {STATUS_LABEL[status]}
                </h2>
                <span className="ml-auto text-xs text-muted-foreground">
                  {columnItems.length}
                </span>
              </div>
              <div className="min-h-80 space-y-2 p-2">
                {columnItems.length === 0 ? (
                  <div className="flex min-h-24 items-center justify-center rounded-md border border-dashed border-border/70 px-3 text-center text-xs text-muted-foreground">
                    Drop actions here
                  </div>
                ) : (
                  columnItems.map((item) => (
                    <div
                      key={item.id}
                      role="button"
                      tabIndex={0}
                      draggable
                      className={cn(
                        "group cursor-grab rounded-md border border-border/80 bg-[var(--lens-surface-control)] p-3 text-left shadow-sm outline-none transition active:cursor-grabbing hover:border-border hover:bg-[var(--lens-bg-hover)]",
                        selectedId === item.id
                          ? "border-ring bg-[var(--lens-bg-hover)]"
                          : "",
                        draggedId === item.id ? "opacity-50" : "",
                      )}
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
                      <div className="flex items-start gap-2">
                        <span
                          className={cn(
                            "mt-1 size-2 rounded-full",
                            statusDotClass(item.status),
                          )}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium">
                            {item.title}
                          </div>
                          <div className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">
                            {item.description ||
                              item.project ||
                              "No description"}
                          </div>
                        </div>
                        <IconButton
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition hover:bg-accent hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                          title="Open action detail"
                          aria-label="Open action detail"
                          onClick={(event) => {
                            event.stopPropagation();
                            onOpenDetail(item.id);
                          }}
                        >
                          <PanelRightOpen className="size-4" />
                        </IconButton>
                      </div>
                      <div className="mt-3 flex flex-wrap gap-1.5">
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
                      <div className="mt-3 flex gap-1">
                        {statuses.map((nextStatus) => (
                          <Button
                            key={nextStatus}
                            type="button"
                            variant="ghost"
                            size="xs"
                            className={cn(
                              "h-1.5 flex-1 rounded-full",
                              nextStatus === item.status
                                ? "bg-[var(--lens-surface-selected)]"
                                : "bg-border",
                            )}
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
    <div className="h-full min-h-0 overflow-auto p-5">
      <div className="grid min-w-[58rem] gap-4 xl:grid-cols-[minmax(0,1fr)_18rem]">
        <section className="overflow-hidden rounded-md border border-border/80 bg-[var(--lens-surface-panel)]">
          <div className="flex h-12 items-center gap-3 border-b border-border/80 px-4">
            <CalendarDays className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold">{monthLabel}</h2>
            <span className="ml-auto text-xs text-muted-foreground">
              {scheduledCount} scheduled
            </span>
          </div>
          <div className="grid grid-cols-7 border-b border-border/80 bg-[var(--lens-surface-subtle)]">
            {weekdayLabels.map((label) => (
              <div
                key={label}
                className="border-r border-border/70 px-2 py-2 text-xs font-medium uppercase text-muted-foreground last:border-r-0"
              >
                {label}
              </div>
            ))}
          </div>
          <div className="grid grid-cols-7">
            {cells.map((cell) => (
              <div
                key={cell.key}
                className={cn(
                  "min-h-32 border-r border-t border-border/70 p-2 last:border-r-0",
                  !cell.inMonth
                    ? "bg-[var(--lens-surface-control)] text-muted-foreground/60"
                    : "bg-[var(--lens-surface-panel)]",
                  cell.key === todayKey ? "bg-sky-400/5" : "",
                )}
              >
                <div className="mb-2 flex items-center gap-2">
                  <span
                    className={cn(
                      "flex size-6 items-center justify-center rounded-full text-xs",
                      cell.key === todayKey
                        ? "bg-[var(--lens-accent-faint)] text-[var(--lens-text-on-accent)]"
                        : "",
                    )}
                  >
                    {cell.date.getDate()}
                  </span>
                  {cell.items.length > 0 ? (
                    <span className="ml-auto text-[11px] text-muted-foreground">
                      {cell.items.length}
                    </span>
                  ) : null}
                </div>
                <div className="space-y-1">
                  {cell.items.slice(0, 4).map((item) => (
                    <CalendarItem
                      key={item.id}
                      item={item}
                      selected={selectedId === item.id}
                      onSelect={onSelect}
                    />
                  ))}
                  {cell.items.length > 4 ? (
                    <div className="px-1.5 text-[11px] text-muted-foreground">
                      +{cell.items.length - 4} more
                    </div>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-md border border-border/80 bg-[var(--lens-surface-panel)]">
          <div className="border-b border-border/80 px-3 py-3">
            <div className="text-sm font-semibold">Unscheduled</div>
            <div className="text-xs text-muted-foreground">
              {unscheduled.length} without a date
            </div>
          </div>
          <div className="max-h-[calc(100vh-11rem)] overflow-auto p-2">
            {unscheduled.length === 0 ? (
              <div className="rounded-md border border-dashed border-border/70 px-3 py-8 text-center text-xs text-muted-foreground">
                Everything has a date.
              </div>
            ) : (
              <div className="space-y-1">
                {unscheduled.map((item) => (
                  <Button
                    key={item.id}
                    type="button"
                    variant="ghost"
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-[var(--lens-surface-control-hover)]",
                      selectedId === item.id
                        ? "bg-[var(--lens-surface-selected)]"
                        : "",
                    )}
                    onClick={() => onSelect(item.id)}
                  >
                    <Circle className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">
                      {item.title}
                    </span>
                    <span
                      className={cn(
                        "size-2 rounded-full",
                      statusDotClass(item.status),
                    )}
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
      className={cn(
        "flex w-full items-center gap-1.5 rounded-sm border border-transparent bg-[var(--lens-surface-control-hover)] px-1.5 py-1 text-left text-xs hover:border-border hover:bg-[var(--lens-surface-muted)]",
        selected ? "border-ring bg-[var(--lens-surface-selected)]" : "",
      )}
      onClick={() => onSelect(item.id)}
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          statusDotClass(item.status),
        )}
      />
      <span className="min-w-0 flex-1 truncate">{item.title}</span>
      {item.scheduledStart ? (
        <span className="shrink-0 text-[11px] text-muted-foreground">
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
