import type { PaneResolver } from "@/ports/WindowPort";
import { TabStrip, WindowFrame } from "@/design/patterns";
import { IconButton } from "@/design/primitives";
import type { WorkbenchPane, WorkbenchSlotId } from "@/workbench/protocol";
import { Maximize2, X } from "lucide-react";

export type WorkbenchSlotProps = {
  activePaneId: string | null;
  onClosePane: (paneId: string) => void;
  onFocusPane: (paneId: string) => void;
  onFloatPane: (paneId: string) => void;
  panes: WorkbenchPane[];
  resolvePane: PaneResolver;
  slot: WorkbenchSlotId;
};

export function WorkbenchSlot({
  activePaneId,
  onClosePane,
  onFocusPane,
  onFloatPane,
  panes,
  resolvePane,
  slot,
}: WorkbenchSlotProps) {
  const activePane =
    panes.find((pane) => pane.id === activePaneId) ??
    panes.find((pane) => pane.active) ??
    panes[0] ??
    null;

  return (
    <WindowFrame
      className="relative h-full rounded-none border-0 bg-transparent"
      data-slot-id={slot}
    >
      {panes.length > 1 ? (
        <div className="flex min-h-9 items-center gap-2 border-b border-border px-2 py-1">
          <TabStrip
            className="min-w-0 flex-1"
            activeId={activePane?.id ?? null}
            items={panes.map((pane) => ({
              id: pane.id,
              label: pane.title,
            }))}
            onSelect={onFocusPane}
          />
          {activePane ? (
            <PaneControls
              pane={activePane}
              onClosePane={onClosePane}
              onFloatPane={onFloatPane}
            />
          ) : null}
        </div>
      ) : (
        activePane ? (
          <div className="pointer-events-none absolute right-2 top-2 z-20 flex opacity-55 transition-opacity hover:opacity-100">
            <PaneControls
              pane={activePane}
              onClosePane={onClosePane}
              onFloatPane={onFloatPane}
            />
          </div>
        ) : null
      )}
      <div className="min-h-0 min-w-0 overflow-hidden">
        {activePane ? resolvePane(activePane) : null}
      </div>
    </WindowFrame>
  );
}

function PaneControls({
  onClosePane,
  onFloatPane,
  pane,
}: {
  onClosePane: (paneId: string) => void;
  onFloatPane: (paneId: string) => void;
  pane: WorkbenchPane;
}) {
  const canClose = !pane.pinned && pane.closable !== false;
  return (
    <div className="pointer-events-auto flex shrink-0 items-center gap-1">
      <IconButton
        aria-label={`Float ${pane.title}`}
        className="h-6 min-h-6 w-6 min-w-6 text-muted-foreground"
        onClick={() => onFloatPane(pane.id)}
        title={`Float ${pane.title}`}
        variant="ghost"
      >
        <Maximize2 className="size-3" />
      </IconButton>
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
