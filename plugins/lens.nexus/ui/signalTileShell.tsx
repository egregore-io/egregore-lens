// The D5 signal tile shell, shared by every tile in an agent session lane
// and ordinary discussion messages. A collapsed tile defers its body; a
// `preview` (a message's own text) shows whether the tile is open or not.
import { useId, useState, type ReactNode } from "react";

export function SignalTileShell({
  body,
  initiallyExpanded = false,
  glyph,
  preview,
  summary,
  tag,
  toggleLabel,
  tone,
}: {
  body: () => ReactNode;
  initiallyExpanded?: boolean;
  glyph: ReactNode;
  preview?: ReactNode;
  summary: ReactNode;
  tag: ReactNode;
  toggleLabel: string;
  tone: "dm" | "post";
}) {
  const [collapsed, setCollapsed] = useState(!initiallyExpanded);
  const bodyId = useId();
  const heading = (
    <>
      <span className="nx-signal-glyph" aria-hidden="true">{glyph}</span>
      <span className="nx-signal-sum">{summary}</span>
      <span className="nx-signal-tag">{tag}</span>
    </>
  );
  return (
    <div className="nx-signal-tile" data-tone={tone}>
      <div
        className="nx-signal-head"
        data-clickable="true"
        onClick={() => setCollapsed((previous) => !previous)}
      >
        {heading}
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
      {preview ? <div className="nx-signal-preview">{preview}</div> : null}
      {!collapsed ? (
        <div className="nx-signal-body" id={bodyId}>
          {body()}
        </div>
      ) : null}
    </div>
  );
}
