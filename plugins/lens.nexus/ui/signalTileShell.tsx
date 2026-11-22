// The D5 signal tile shell, shared by every tile in an agent session lane
// (bus messages and harness notices): glyph box, summary, right-aligned
// tag, and the caret disclosure button. Collapsed by default; the body is
// rendered only while open, so its content costs nothing collapsed.
import { useId, useState, type ReactNode } from "react";

export function SignalTileShell({
  body,
  glyph,
  summary,
  tag,
  toggleLabel,
  tone,
}: {
  body: () => ReactNode;
  glyph: string;
  summary: ReactNode;
  tag: string;
  toggleLabel: string;
  tone: "dm" | "post";
}) {
  const [collapsed, setCollapsed] = useState(true);
  const bodyId = useId();
  return (
    <div className="nx-signal-tile" data-tone={tone}>
      <div
        className="nx-signal-head"
        data-clickable="true"
        onClick={() => setCollapsed((previous) => !previous)}
      >
        <span className="nx-signal-glyph" aria-hidden="true">
          {glyph}
        </span>
        <span className="nx-signal-sum">{summary}</span>
        <span className="nx-signal-tag">{tag}</span>
        <button
          type="button"
          className="nx-signal-lane-link"
          aria-controls={bodyId}
          aria-expanded={!collapsed}
          aria-label={toggleLabel}
          onClick={(event) => {
            event.stopPropagation();
            setCollapsed((previous) => !previous);
          }}
        >
          <span className="nx-signal-caret" data-open={collapsed ? "false" : "true"}>
            ⌄
          </span>
        </button>
      </div>
      {!collapsed ? (
        <div className="nx-signal-body" id={bodyId}>
          {body()}
        </div>
      ) : null}
    </div>
  );
}
