import { CopySign } from "@/ui/design/motion/CopyWords";
import { Check, ArrowRight, ArrowUpRight, Hash, Maximize2, MessageSquare, Minimize2, SquareArrowOutUpRight, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type { PeekActions } from "./ReferencePeek";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";

const icons = {
  "Go to board": ArrowRight, "Go to Action Board": ArrowRight, "Open chat": MessageSquare, "Open channel": Hash,
  "Open discussion": MessageSquare, "Go to conversation": ArrowUpRight, Open: SquareArrowOutUpRight,
};

type HeaderToolsProps = {
  primaryAction?: ReactNode;
  expanded: boolean;
  onExpand: () => void;
  onClose?: () => void;
};

export function PeekHeaderTools({ primaryAction, expanded, onExpand, onClose }: HeaderToolsProps) {
  const phone = usePhoneLayout();
  if (phone) return null;
  const Expand = expanded ? Minimize2 : Maximize2;
  const label = expanded ? "Collapse" : "Expand";
  return <span className="lens-peek-header-tools">
    {primaryAction !== undefined ? primaryAction : (
      <button type="button" className="lens-peek-action" aria-label={label} title={label} aria-expanded={expanded} onClick={onExpand}>
        <Expand aria-hidden="true" />
      </button>
    )}
    {onClose && <button type="button" className="lens-peek-action" aria-label="Close" title="Close (Esc)" onClick={onClose}>
      <X aria-hidden="true" />
    </button>}
  </span>;
}

export function CopyPeekRef({ value, inline = false }: { value: string; inline?: boolean }) {
  const [feedback, setFeedback] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!inline || !feedback) return;
    const timer = window.setTimeout(() => setFeedback(""), 1600);
    return () => window.clearTimeout(timer);
  }, [inline, feedback, attempt]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback("Copied");
    } catch {
      setFeedback("Copy failed");
    } finally {
      if (inline) setAttempt(count => count + 1);
    }
  }
  if (inline) return <button type="button" className="lens-peek-scope lens-ticket-copy-ref"
    aria-label={`Copy ${value}`} title={`Copy ${value}`} onClick={copy}>
    {value}<span role="status">{feedback && (
      <span key={attempt} className="lens-ticket-copy-feedback">
        {feedback === "Copied" && <Check size={12} aria-hidden="true" />}
        {feedback}
      </span>
    )}</span>
  </button>;
  return <button type="button" className="lens-peek-action lens-peek-copy" aria-label={`Copy ${value}`}
    title={feedback || `Copy ${value}`} onClick={copy} onBlur={() => setFeedback("")} onMouseLeave={() => setFeedback("")}>
    <CopySign copied={feedback === "Copied"} />
    {feedback && <span role="status">{feedback}</span>}
  </button>;
}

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
        aria-label={label}
        title={label}
        onClick={() => {
          if (phone || labelled) onClose?.();
          actions.open?.();
        }}
      >
        {labelled ? (
          <>
            <ArrowUpRight aria-hidden="true" />
            <span>Open Action Board</span>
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
