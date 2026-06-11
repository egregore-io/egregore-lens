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
import "./layout.css";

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
      className="lens-layout-slot-frame"
      data-slot-id={slot}
    >
      {hasTabBar ? (
        <div
          className="lens-workbench-tab-bar lens-layout-tab-bar u-row u-gap-2"
          data-slot-id={slot}
        >
          <div className="lens-tab-strip u-min-w-0 u-flex-1" role="tablist">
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
            <div className="lens-workbench-tab-actions u-row u-shrink-0 u-gap-1">
              {slot === "bottom" ? (
                <IconButton
                  aria-label="Open dock tab"
                  className="lens-layout-chrome-button"
                  disabled
                  title="Open dock tab"
                  variant="ghost"
                >
                  <Plus className="lens-layout-action-icon" />
                </IconButton>
              ) : null}
              {slot === "right" && maximized && onRestoreMaximized ? (
                <IconButton
                  aria-label="Restore side panel"
                  className="lens-layout-chrome-button"
                  onClick={onRestoreMaximized}
                  title="Restore side panel"
                  variant="ghost"
                >
                  <Minimize2 className="lens-layout-action-icon" />
                </IconButton>
              ) : null}
              {onCloseSlot ? (
                <IconButton
                  aria-label={slot === "right" ? "Hide side panel" : "Close dock"}
                  className="lens-layout-chrome-button"
                  onClick={onCloseSlot}
                  title={slot === "right" ? "Hide side panel" : "Close dock"}
                  variant="ghost"
                >
                  <X className="lens-layout-action-icon" />
                </IconButton>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        activePane ? (
          <div className="lens-layout-pane-controls">
            <PaneControls
              pane={activePane}
              onClosePane={onClosePane}
            />
          </div>
        ) : null
      )}
      <div
        className="lens-workbench-slot-content u-min-h-0 u-min-w-0"
        data-tab-bar={hasTabBar ? "true" : "false"}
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
          <Icon className="lens-workbench-tab-icon" />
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
            <X className="lens-layout-action-icon" />
          </span>
        ) : null}
      </span>
      <span className="u-truncate">{pane.title}</span>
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
    <div className="lens-layout-pane-controls-group u-row u-shrink-0 u-gap-1">
      <IconButton
        aria-label={`Close ${pane.title}`}
        className="lens-layout-chrome-button"
        disabled={!canClose}
        onClick={() => onClosePane(pane.id)}
        title={canClose ? `Close ${pane.title}` : `${pane.title} is pinned`}
        variant="ghost"
      >
        <X className="lens-layout-control-icon" />
      </IconButton>
    </div>
  );
}
