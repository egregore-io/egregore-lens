// IDE region — container of one or more *groups* (tabbed sub-areas),
// stacked vertically (left/right regions) or horizontally (bottom).
// Each group has its own tab strip + active panel body. Drag a tab onto:
//   - another tab → reorder / move into that group
//   - tab strip empty area → append into that group
//   - body upper edge → split: new group above (or left, in bottom region)
//   - body lower edge → split: new group below (or right)
//
// Tab × buttons hide the panel (UI-only). The activity-bar icon brings
// it back at the same group/index.

import type { ReactNode } from "react";
import { useRef, useState } from "react";

export interface RegionPanel {
  id: string;
  label: string;
  body: ReactNode;
}

export interface RegionRenderGroup {
  group: number;
  panels: RegionPanel[];
}

export type RegionId = "left" | "right" | "bottom";

interface Props {
  id: RegionId;
  groups: RegionRenderGroup[];
  // Active tab id per group, looked up via `${region}:${group}`.
  activeTab: Record<string, string | null>;
  onActivate: (region: RegionId, group: number, panelId: string) => void;
  onCloseTab: (panelId: string) => void;
  // Drag state + handlers
  draggingId: string | null;
  onDragStartTab: (panelId: string) => void;
  onDragEnd: () => void;
  // Drop on a tab strip = insert into that group at beforeIndex.
  onDropOnTabStrip: (panelId: string, region: RegionId, group: number, beforeIndex: number) => void;
  // Drop on a panel body's edge = create a new group beside it.
  onDropSplit: (panelId: string, region: RegionId, beside: number, where: "before" | "after") => void;
  // Drop on the empty-region strip (only visible during drag) = plant
  // the panel as the first occupant of a fresh group in this region.
  onDropToEmpty: (panelId: string, region: RegionId) => void;
  emptyLabel: string;
  emptyHint: string;
}

export function Region({
  id,
  groups,
  activeTab,
  onActivate,
  onCloseTab,
  draggingId,
  onDragStartTab,
  onDragEnd,
  onDropOnTabStrip,
  onDropSplit,
  onDropToEmpty,
  emptyLabel,
  emptyHint,
}: Props) {
  const isEmpty = groups.length === 0;
  const dragActive = draggingId !== null;
  // For bottom region, groups stack horizontally; for left/right, vertically.
  const splitOrientation: "vertical" | "horizontal" =
    id === "bottom" ? "horizontal" : "vertical";

  if (isEmpty) {
    // During an active drag, the empty region is itself a drop target —
    // a thin strip the user can release a tab onto. App.tsx is in charge
    // of expanding the region's grid track to a thin strip during drag;
    // when no drag is active it stays at 0px and this render is invisible.
    const emptyDragOver = (e: React.DragEvent<HTMLDivElement>) => {
      if (!dragActive) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
    };
    const emptyDrop = (e: React.DragEvent<HTMLDivElement>) => {
      if (!draggingId) return;
      e.preventDefault();
      e.stopPropagation();
      onDropToEmpty(draggingId, id);
    };
    return (
      <section
        className={`region region-${id} region-empty-shell ${dragActive ? "drag-target" : ""}`}
        aria-label={emptyLabel}
        onDragOver={emptyDragOver}
        onDrop={emptyDrop}
      >
        <header className="region-head region-head-empty">
          <span className="cap region-label">
            {dragActive ? `Drop to add to ${emptyLabel}` : emptyLabel}
          </span>
        </header>
        <div className="region-body">
          {!dragActive && (
            <div className="region-empty">
              <p className="muted">{emptyHint}</p>
            </div>
          )}
        </div>
      </section>
    );
  }

  return (
    <section
      className={`region region-${id} region-split-${splitOrientation}`}
      aria-label={emptyLabel}
    >
      {groups.map((g) => {
        const k = `${id}:${g.group}`;
        const active = activeTab[k] && g.panels.some((p) => p.id === activeTab[k])
          ? activeTab[k]!
          : g.panels[0]?.id ?? null;
        const activeBody = g.panels.find((p) => p.id === active)?.body ?? null;
        return (
          <RegionGroup
            key={k}
            regionId={id}
            group={g.group}
            panels={g.panels}
            activePanelId={active}
            activeBody={activeBody}
            draggingId={draggingId}
            dragActive={dragActive}
            splitOrientation={splitOrientation}
            onActivate={(pid) => onActivate(id, g.group, pid)}
            onCloseTab={onCloseTab}
            onDragStartTab={onDragStartTab}
            onDragEnd={onDragEnd}
            onDropOnTabStrip={(pid, beforeIndex) => onDropOnTabStrip(pid, id, g.group, beforeIndex)}
            onDropSplit={(pid, where) => onDropSplit(pid, id, g.group, where)}
          />
        );
      })}
    </section>
  );
}

// ============================================================
// Group — tab strip + active body, with split drop zones.
// ============================================================

interface GroupProps {
  regionId: RegionId;
  group: number;
  panels: RegionPanel[];
  activePanelId: string | null;
  activeBody: ReactNode;
  draggingId: string | null;
  dragActive: boolean;
  splitOrientation: "vertical" | "horizontal";
  onActivate: (panelId: string) => void;
  onCloseTab: (panelId: string) => void;
  onDragStartTab: (panelId: string) => void;
  onDragEnd: () => void;
  onDropOnTabStrip: (panelId: string, beforeIndex: number) => void;
  onDropSplit: (panelId: string, where: "before" | "after") => void;
}

function RegionGroup({
  panels,
  activePanelId,
  activeBody,
  draggingId,
  dragActive,
  splitOrientation,
  onActivate,
  onCloseTab,
  onDragStartTab,
  onDragEnd,
  onDropOnTabStrip,
  onDropSplit,
}: GroupProps) {
  const bodyRef = useRef<HTMLDivElement>(null);
  // Where, geometrically, would a drop currently land? Used to highlight
  // the right zone overlay.
  const [hoverZone, setHoverZone] = useState<"before" | "middle" | "after" | null>(null);

  const stripDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!dragActive) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  };
  const stripDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!draggingId) return;
    e.preventDefault();
    e.stopPropagation();
    onDropOnTabStrip(draggingId, panels.length);
  };

  // Resolve the drop zone from pointer coords vs the body's rect.
  // Used by both dragover (visual) and drop (action) so they can never
  // disagree. Computing per-event avoids the React-state race that
  // would let a stale "middle" sneak through right when the cursor
  // crosses a child element (dragleave fires on the body even though
  // we're still semantically inside it).
  const zoneFromEvent = (e: React.DragEvent<HTMLDivElement>):
    "before" | "middle" | "after" | null => {
    if (!bodyRef.current) return null;
    const rect = bodyRef.current.getBoundingClientRect();
    const pos = splitOrientation === "vertical"
      ? e.clientY - rect.top
      : e.clientX - rect.left;
    const size = splitOrientation === "vertical" ? rect.height : rect.width;
    if (size <= 0) return null;
    const ratio = pos / size;
    if (ratio < 0.3) return "before";
    if (ratio > 0.7) return "after";
    return "middle";
  };

  const bodyDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!dragActive) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const z = zoneFromEvent(e);
    if (z !== hoverZone) setHoverZone(z);
  };
  // Note: NO dragleave clear. Crossing into a child element fires a
  // dragleave on the body even though we're still inside, which would
  // null out the overlay mid-hover. The overlay disappears naturally
  // when the source tab's dragend clears `dragActive`.
  const bodyDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!draggingId) return;
    e.preventDefault();
    e.stopPropagation();
    const zone = zoneFromEvent(e) ?? "middle";
    setHoverZone(null);
    if (zone === "before") {
      onDropSplit(draggingId, "before");
    } else if (zone === "after") {
      onDropSplit(draggingId, "after");
    } else {
      // Middle drop = move into this group (append at end of tab strip).
      onDropOnTabStrip(draggingId, panels.length);
    }
  };

  return (
    <div className="region-group">
      <div
        className={`region-tabs ${dragActive ? "drag-active" : ""}`}
        role="tablist"
        onDragOver={stripDragOver}
        onDrop={stripDrop}
      >
        {panels.map((p, i) => (
          <RegionTab
            key={p.id}
            panel={p}
            active={p.id === activePanelId}
            dragging={p.id === draggingId}
            dragActive={dragActive}
            onActivate={() => onActivate(p.id)}
            onClose={() => onCloseTab(p.id)}
            onDragStart={() => onDragStartTab(p.id)}
            onDragEnd={onDragEnd}
            onDropBefore={() => draggingId && onDropOnTabStrip(draggingId, i)}
          />
        ))}
      </div>
      <div
        ref={bodyRef}
        className="region-group-body"
        onDragOver={bodyDragOver}
        onDrop={bodyDrop}
      >
        {activeBody}
        {dragActive && hoverZone && (
          <div
            className={`region-drop-overlay region-drop-${splitOrientation}-${hoverZone}`}
            aria-hidden
          />
        )}
      </div>
    </div>
  );
}

// ============================================================
// Tab
// ============================================================

interface TabProps {
  panel: RegionPanel;
  active: boolean;
  dragging: boolean;
  dragActive: boolean;
  onActivate: () => void;
  onClose: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDropBefore: () => void;
}

function RegionTab({
  panel,
  active,
  dragging,
  dragActive,
  onActivate,
  onClose,
  onDragStart,
  onDragEnd,
  onDropBefore,
}: TabProps) {
  const dragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!dragActive) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  };
  const drop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!dragActive) return;
    e.preventDefault();
    e.stopPropagation();
    onDropBefore();
  };
  return (
    <div
      className={`region-tab ${active ? "is-active" : ""} ${dragging ? "is-dragging" : ""}`}
      role="tab"
      aria-selected={active}
      draggable
      onClick={onActivate}
      onDragStart={(e) => {
        e.dataTransfer.setData("text/x-lens-panel-id", panel.id);
        e.dataTransfer.effectAllowed = "move";
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onDragOver={dragOver}
      onDrop={drop}
      title={panel.label}
    >
      <span className="region-tab-label">{panel.label}</span>
      <button
        type="button"
        className="region-tab-close"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        title={`Hide ${panel.label} view — scaffold stays mounted; re-open via the activity bar`}
        aria-label={`Hide ${panel.label} view`}
      >
        ✕
      </button>
    </div>
  );
}
