import { ArrowRight, ArrowUpRight, Hash, Maximize2, MessageSquare, Minimize2, SquareArrowOutUpRight } from "lucide-react";
import type { ReactNode } from "react";
import type { PeekActions } from "./ReferencePeek";

const icons = {
  "Go to board": ArrowRight, "Go to Action Board": ArrowRight, "Open chat": MessageSquare, "Open channel": Hash,
  "Open discussion": MessageSquare, "Go to conversation": ArrowUpRight, Open: SquareArrowOutUpRight,
};

export function PeekFoot({ actions, expanded, onExpand, controls }: {
  actions: PeekActions; expanded: boolean; onExpand: () => void; controls?: ReactNode;
}) {
  const label = actions.label ?? "Open";
  const Source = icons[label];
  const labelled = label === "Go to Action Board";
  const Expand = expanded ? Minimize2 : Maximize2;
  const expandLabel = expanded ? "Collapse" : "Expand";
  return <div className="lens-peek-foot">
    {actions.open && (
      <button
        type="button"
        className={labelled ? "lens-peek-btn" : "lens-peek-action"}
        aria-label={labelled ? undefined : label}
        title={label}
        onClick={actions.open}
      >
        <Source aria-hidden="true" />
        {labelled ? <span>{label}</span> : null}
      </button>
    )}
    {actions.conversation && <button type="button" className="lens-peek-action" aria-label="Go to conversation" title="Go to conversation" onClick={actions.conversation}><ArrowUpRight aria-hidden="true" /></button>}
    <span className="lens-peek-foot-space" aria-hidden="true" />
    {controls}
    <button type="button" className="lens-peek-action" aria-label={expandLabel} title={expandLabel} aria-expanded={expanded} onClick={onExpand}><Expand aria-hidden="true" /></button>
  </div>;
}
