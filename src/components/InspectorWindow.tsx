// Inspector — floating debugger window (not part of the workspace grid).
//
// Lives as a fixed-position overlay so it can be toggled on/off without
// reflowing the workspace. Has its own chrome (title bar + close button)
// and a slightly different aesthetic to read as a tool, not a scaffold.
//
// v1: fixed position (right side, top-anchored). v2: draggable + resizable
// + dockable to bottom/left/right (see features.md).

import { ContextInspector } from "./ContextInspector";
import type { ContextSnapshot } from "../lib/types";

interface Props {
  snapshot: ContextSnapshot | null;
  onClose: () => void;
}

export function InspectorWindow({ snapshot, onClose }: Props) {
  const cycle = snapshot ? `cycle ${snapshot.episode}` : "no context";
  const turns = snapshot?.history?.length ?? 0;

  return (
    <aside
      className="inspector-window"
      role="complementary"
      aria-label="Inspector"
    >
      <header className="inspector-window-head">
        <div className="inspector-window-title">
          <span className="cap">Inspector</span>
          <span className="inspector-window-subtitle mono">
            {cycle} · {turns} turn{turns === 1 ? "" : "s"}
          </span>
        </div>
        <button
          className="panel-icon-btn"
          onClick={onClose}
          title="Close inspector"
          aria-label="Close inspector"
        >
          ✕
        </button>
      </header>
      <div className="inspector-window-body">
        <ContextInspector snapshot={snapshot} />
      </div>
    </aside>
  );
}
