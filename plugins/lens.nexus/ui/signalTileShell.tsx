// The D5 signal tile shell, shared by every tile in an agent session lane
// and ordinary discussion messages. Disclosure tiles defer rendering their
// bodies until expanded. A linked discussion shows its text immediately.
import { useId, useState, type ReactNode } from "react";

export function SignalTileShell({
  body,
  onOpen,
  glyph,
  summary,
  tag,
  toggleLabel,
  tone,
}: {
  body: () => ReactNode;
  onOpen?: () => void;
  glyph: ReactNode;
  summary: ReactNode;
  tag: string;
  toggleLabel: string;
  tone: "dm" | "post";
}) {
  const [collapsed, setCollapsed] = useState(true);
  const bodyId = useId();
  const heading = (
    <>
      <span className="nx-signal-glyph" aria-hidden="true">{glyph}</span>
      <span className="nx-signal-sum">{summary}</span>
      <span className="nx-signal-tag">{tag}</span>
    </>
  );
  if (onOpen) return (
    <div className="nx-signal-tile" data-tone={tone}>
      <button type="button" className="nx-signal-head" data-clickable="true" aria-label={toggleLabel} onClick={onOpen}>
        {heading}
      </button>
      <div className="nx-signal-body">{body()}</div>
    </div>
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
      {!collapsed ? (
        <div className="nx-signal-body" id={bodyId}>
          {body()}
        </div>
      ) : null}
    </div>
  );
}
