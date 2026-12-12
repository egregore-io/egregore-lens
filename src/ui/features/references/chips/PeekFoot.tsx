import { ArrowRight, ArrowUpRight, Hash, Maximize2, MessageSquare, Minimize2, SquareArrowOutUpRight, X } from "lucide-react";
import type { ReactNode } from "react";
import type { PeekActions } from "./ReferencePeek";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";

const icons = {
  "Go to board": ArrowRight, "Go to Action Board": ArrowRight, "Open chat": MessageSquare, "Open channel": Hash,
  "Open discussion": MessageSquare, "Go to conversation": ArrowUpRight, Open: SquareArrowOutUpRight,
};

export function PeekFoot({
  actions,
  expanded,
  onExpand,
  onClose,
  controls,
  hideExpand = false,
  showClose = false,
}: {
  actions: PeekActions;
  expanded: boolean;
  onExpand: () => void;
  onClose?: () => void;
  controls?: ReactNode;
  hideExpand?: boolean;
  showClose?: boolean;
}) {
  const label = actions.label ?? "Open";
  const phone = usePhoneLayout();
  const Source = icons[label];
  const labelled = label === "Go to Action Board";
  const Expand = expanded ? Minimize2 : Maximize2;
  const expandLabel = expanded ? "Collapse" : "Expand";
  return <div className="lens-peek-foot">
    {actions.open && (
      <button
        type="button"
        className={labelled ? "lens-peek-btn" : "lens-peek-action"}
        data-peek-initial={labelled ? "true" : undefined}
        aria-label={labelled ? undefined : label}
        title={label}
        onClick={() => {
          if (phone || labelled) onClose?.();
          actions.open?.();
        }}
      >
        {labelled ? (
          <>
            <span>{label}</span>
            <Source aria-hidden="true" />
          </>
        ) : (
          <Source aria-hidden="true" />
        )}
      </button>
    )}
    {actions.conversation && <button type="button" className="lens-peek-action" aria-label="Go to conversation" title="Go to conversation" onClick={actions.conversation}><ArrowUpRight aria-hidden="true" /></button>}
    <span className="lens-peek-foot-space" aria-hidden="true" />
    {controls}
    {!hideExpand && (
      <button type="button" className="lens-peek-action" aria-label={expandLabel} title={expandLabel} aria-expanded={expanded} onClick={onExpand}><Expand aria-hidden="true" /></button>
    )}
    {showClose && onClose && (
      <button type="button" className="lens-peek-action" aria-label="Close" title="Close (Esc)" onClick={onClose}><X aria-hidden="true" /></button>
    )}
  </div>;
}
