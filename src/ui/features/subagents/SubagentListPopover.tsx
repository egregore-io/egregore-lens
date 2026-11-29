import { useEffect, useMemo, useRef, useState } from "react";
import { Users } from "lucide-react";
import { cn } from "@/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives/overlays";
import {
  formatSubagentElapsed,
  formatSubagentsRunningLabel,
  liveSubagentsOf,
  type RunningSubagentItem,
} from "./subagents";
import "./subagents.css";

export type SubagentListPopoverProps = {
  items: readonly RunningSubagentItem[];
  showParentAgent?: boolean;
  compactCountOnly?: boolean;
  triggerVariant?: "bar" | "chip" | "badge" | "pill";
  triggerClassName?: string;
  align?: "start" | "center" | "end";
  side?: "top" | "right" | "bottom" | "left";
  onOpenBriefTasks?: () => void;
  stopPropagationOnTrigger?: boolean;
  testId?: string;
};

export function SubagentListPopover({
  items,
  showParentAgent = false,
  compactCountOnly = false,
  triggerVariant = "bar",
  triggerClassName,
  align = "start",
  side = "bottom",
  onOpenBriefTasks,
  stopPropagationOnTrigger = false,
  testId,
}: SubagentListPopoverProps) {
  const [open, setOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const liveItems = useMemo(() => {
    const byKey = new Map<string, RunningSubagentItem>();
    for (const item of items) {
      const valid = liveSubagentsOf([item])[0];
      if (!valid) continue;
      const key = `${item.parentAgentId ?? item.parentSessionId ?? item.parentAgent ?? ""}::${valid.id}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          ...valid,
          ...(item.parentAgent ? { parentAgent: item.parentAgent } : {}),
          ...(item.parentAgentId ? { parentAgentId: item.parentAgentId } : {}),
          ...(item.parentSessionId ? { parentSessionId: item.parentSessionId } : {}),
        });
      }
    }
    return [...byKey.values()].sort(
      (left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id),
    );
  }, [items]);

  useEffect(() => {
    if (liveItems.length === 0 && open) {
      setOpen(false);
    }
  }, [liveItems.length, open]);

  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open]);

  if (liveItems.length === 0) return null;

  const label = formatSubagentsRunningLabel(liveItems.length);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          className={cn(
            "lens-subagents-trigger",
            triggerVariant === "chip" && "lens-chip",
            triggerClassName,
          )}
          data-variant={triggerVariant}
          data-testid={testId}
          aria-label={label}
          title={label}
          onClick={
            stopPropagationOnTrigger
              ? (event) => {
                  event.stopPropagation();
                }
              : undefined
          }
        >
          <Users className="lens-subagents-icon" aria-hidden="true" />
          <span className="lens-subagents-trigger-label">
            {compactCountOnly ? liveItems.length : label}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align={align}
        side={side}
        className="lens-subagents-popover"
        data-testid={testId ? `${testId}-popover` : "subagents-popover"}
        onEscapeKeyDown={() => {
          setOpen(false);
          const trigger = triggerRef.current;
          if (trigger && trigger.isConnected) {
            trigger.focus();
          }
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const trigger = triggerRef.current;
          if (trigger && trigger.isConnected) {
            trigger.focus();
          }
        }}
        onPointerDownOutside={
          stopPropagationOnTrigger ? (event) => event.stopPropagation() : undefined
        }
      >
        <div className="lens-subagents-popover-head">
          <span className="lens-subagents-popover-title">
            <Users className="lens-subagents-icon" aria-hidden="true" />
            <span>{label}</span>
          </span>
          {onOpenBriefTasks ? (
            <button
              type="button"
              className="lens-subagents-brief-btn"
              onClick={() => {
                setOpen(false);
                onOpenBriefTasks();
              }}
            >
              Brief
            </button>
          ) : null}
        </div>
        <div className="lens-subagents-list" role="list">
          {liveItems.map((item) => (
            <div
              key={`${item.parentAgentId ?? item.parentSessionId ?? item.parentAgent ?? ""}:${item.id}`}
              className="lens-subagents-row"
              role="listitem"
            >
              <div className="lens-subagents-row-top">
                <span className="lens-subagents-who">{item.who}</span>
                {showParentAgent && item.parentAgent ? (
                  <span className="lens-subagents-parent">{item.parentAgent}</span>
                ) : null}
                <span className="lens-subagents-elapsed">
                  {formatSubagentElapsed(item.startedAt, nowMs)}
                </span>
              </div>
              {item.task || item.model ? (
                <div className="lens-subagents-row-bottom">
                  {item.task ? (
                    <div className="lens-subagents-task" title={item.task}>
                      {item.task}
                    </div>
                  ) : null}
                  {item.model ? (
                    <code className="lens-subagents-model" title={item.model}>
                      {item.model}
                    </code>
                  ) : null}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
