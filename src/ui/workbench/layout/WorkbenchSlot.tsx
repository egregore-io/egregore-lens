import { memo } from "react";
import type { PaneResolver } from "@/ports";
import { WindowFrame } from "@/ui/design/patterns";
import { Button, IconButton } from "@/ui/design/primitives";
import {
  resolvePaneContribution,
  type WorkbenchPane,
  type WorkbenchSlotId,
} from "@/ui/workbench/protocol";
import { Minimize2, Plus, X } from "lucide-react";

export type WorkbenchSlotProps = {
  activePaneId: string | null;
  onClosePane: (paneId: string) => void;
  onCloseSlot?: () => void;
  onFocusPane: (paneId: string) => void;
  onRestoreMaximized?: () => void;
  panes: WorkbenchPane[];
  resolvePane: PaneResolver;
  maximized?: boolean;
  slot: WorkbenchSlotId;
};

export const WorkbenchSlot = memo(function WorkbenchSlot({
  activePaneId,
  onClosePane,
  onCloseSlot,
  onFocusPane,
  onRestoreMaximized,
  panes,
  resolvePane,
  maximized = false,
  slot,
}: WorkbenchSlotProps) {
  const activePane =
    panes.find((pane) => pane.id === activePaneId) ??
    panes.find((pane) => pane.active) ??
    panes[0] ??
    null;
  const hasTabBar =
    slot === "bottom" || (slot === "right" && maximized) || (slot !== "right" && panes.length > 1);

  return (
    <WindowFrame
      className="relative h-full w-full min-w-0 rounded-none border-0 bg-transparent"
      data-slot-id={slot}
    >
      {hasTabBar ? (
        <div
          className="lens-workbench-tab-bar flex min-h-9 items-center gap-2 border-b border-border px-2 py-1"
          data-slot-id={slot}
        >
          <div className="lens-tab-strip min-w-0 flex-1" role="tablist">
            {panes.map((pane) => (
              <Button
                aria-selected={pane.id === activePane?.id}
                key={pane.id}
                onClick={() => onFocusPane(pane.id)}
                role="tab"
                variant="ghost"
              >
                <WorkbenchPaneTabLabel
                  pane={pane}
                  onClosePane={onClosePane}
                />
              </Button>
            ))}
          </div>
          {slot === "bottom" || (slot === "right" && maximized) ? (
            <div className="lens-workbench-tab-actions flex shrink-0 items-center gap-1">
              {slot === "bottom" ? (
                <IconButton
                  aria-label="Open dock tab"
                  className="h-6 min-h-6 w-6 min-w-6 text-muted-foreground"
                  disabled
                  title="Open dock tab"
                  variant="ghost"
                >
                  <Plus className="size-3.5" />
                </IconButton>
              ) : null}
              {slot === "right" && maximized && onRestoreMaximized ? (
                <IconButton
                  aria-label="Restore side panel"
                  className="h-6 min-h-6 w-6 min-w-6 text-muted-foreground"
                  onClick={onRestoreMaximized}
                  title="Restore side panel"
                  variant="ghost"
                >
                  <Minimize2 className="size-3.5" />
                </IconButton>
              ) : null}
              {onCloseSlot ? (
                <IconButton
                  aria-label={slot === "right" ? "Hide side panel" : "Close dock"}
                  className="h-6 min-h-6 w-6 min-w-6 text-muted-foreground"
                  onClick={onCloseSlot}
                  title={slot === "right" ? "Hide side panel" : "Close dock"}
                  variant="ghost"
                >
                  <X className="size-3.5" />
                </IconButton>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        activePane ? (
          <div className="pointer-events-none absolute right-2 top-2 z-20 flex opacity-55 transition-opacity hover:opacity-100">
            <PaneControls
              pane={activePane}
              onClosePane={onClosePane}
            />
          </div>
        ) : null
      )}
      <div
        className={`lens-workbench-slot-content min-h-0 min-w-0 overflow-hidden ${
          hasTabBar ? "row-start-2" : "row-start-1 row-end-3"
        } h-full w-full`}
        data-maximized={maximized ? "true" : "false"}
        data-slot-id={slot}
      >
        {activePane ? resolvePane(activePane) : null}
      </div>
    </WindowFrame>
  );
}, areWorkbenchSlotPropsEqual);

function areWorkbenchSlotPropsEqual(
  previous: WorkbenchSlotProps,
  next: WorkbenchSlotProps,
) {
  return (
    previous.activePaneId === next.activePaneId &&
    previous.onClosePane === next.onClosePane &&
    previous.onCloseSlot === next.onCloseSlot &&
    previous.onFocusPane === next.onFocusPane &&
    previous.onRestoreMaximized === next.onRestoreMaximized &&
    previous.panes === next.panes &&
    previous.resolvePane === next.resolvePane &&
    previous.maximized === next.maximized &&
    previous.slot === next.slot
  );
}

function WorkbenchPaneTabLabel({
  onClosePane,
  pane,
}: {
  onClosePane: (paneId: string) => void;
  pane: WorkbenchPane;
}) {
  const contribution = resolvePaneContribution(pane);
  const Icon = contribution?.Icon;
  const canClose = !pane.pinned && pane.closable !== false;
  return (
    <span
      className="lens-workbench-tab-label"
      data-closable={canClose ? "true" : "false"}
    >
      <span className="lens-workbench-tab-leading" aria-hidden="true">
        {Icon ? (
          <Icon className="lens-workbench-tab-icon size-3.5 shrink-0" />
        ) : null}
        {canClose ? (
          <span
            className="lens-workbench-tab-close"
            title={`Close ${pane.title}`}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onClosePane(pane.id);
            }}
          >
            <X className="size-3.5" />
          </span>
        ) : null}
      </span>
      <span className="truncate">{pane.title}</span>
    </span>
  );
}

function PaneControls({
  onClosePane,
  pane,
}: {
  onClosePane: (paneId: string) => void;
  pane: WorkbenchPane;
}) {
  const canClose = !pane.pinned && pane.closable !== false;
  return (
    <div className="pointer-events-auto flex shrink-0 items-center gap-1">
      <IconButton
        aria-label={`Close ${pane.title}`}
        className="h-6 min-h-6 w-6 min-w-6 text-muted-foreground"
        disabled={!canClose}
        onClick={() => onClosePane(pane.id)}
        title={canClose ? `Close ${pane.title}` : `${pane.title} is pinned`}
        variant="ghost"
      >
        <X className="size-3" />
      </IconButton>
    </div>
  );
}
