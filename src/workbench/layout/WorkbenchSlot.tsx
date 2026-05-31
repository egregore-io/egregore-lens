import type { PaneResolver } from "@/ports/WindowPort";
import { TabStrip, WindowFrame } from "@/design/patterns";
import type { WorkbenchPane, WorkbenchSlotId } from "@/workbench/protocol";

export type WorkbenchSlotProps = {
  activePaneId: string | null;
  onFocusPane: (paneId: string) => void;
  panes: WorkbenchPane[];
  resolvePane: PaneResolver;
  slot: WorkbenchSlotId;
};

export function WorkbenchSlot({
  activePaneId,
  onFocusPane,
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
      className="h-full rounded-none border-0 bg-transparent"
      data-slot-id={slot}
    >
      {panes.length > 1 ? (
        <div className="border-b border-border px-2 py-1">
          <TabStrip
            activeId={activePane?.id ?? null}
            items={panes.map((pane) => ({
              id: pane.id,
              label: pane.title,
            }))}
            onSelect={onFocusPane}
          />
        </div>
      ) : (
        <div className="hidden" />
      )}
      <div className="min-h-0 min-w-0 overflow-hidden">
        {activePane ? resolvePane(activePane) : null}
      </div>
    </WindowFrame>
  );
}
