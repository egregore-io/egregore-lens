import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CodeXml, Ellipsis, ExternalLink, History, Puzzle } from "lucide-react";
import { DialogFrame } from "@/ui/design/patterns/frames";
import { bindModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";

type MenuProps = {
  inspecting: boolean;
  editing: boolean;
  count: number;
  onInspect(): void;
  onSource(): void;
  onHistory?: () => void;
  onOpenTab?: () => void;
};

export function ReaderMenu({ inspecting, editing, count, onInspect, onSource, onHistory, onOpenTab }: MenuProps) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = bindModalEscapeDismissal(() => {
      setOpen(false);
      trigger.current?.focus();
    });
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
      escape();
    };
  }, [open]);
  const choose = (action: () => void) => {
    setOpen(false);
    trigger.current?.focus();
    action();
  };
  return <div ref={root} className="nr-more">
    <button type="button" aria-expanded={open} ref={trigger} title="Page options" aria-label="Page options"
      onClick={() => setOpen(value => !value)}><Ellipsis size={18} aria-hidden /></button>
    {open && <div className="nr-options" role="group" aria-label="Page tools">
      <button type="button" disabled={editing} aria-pressed={inspecting} onClick={() => choose(onInspect)}>
        <Puzzle aria-hidden size={16} />Inspect components {count > 0 && <small>{count}</small>}
      </button>
      {onHistory && <button type="button" onClick={() => choose(onHistory)}>
        <History aria-hidden size={16} />Revision history
      </button>}
      <button type="button" onClick={() => choose(onSource)}>
        <CodeXml aria-hidden size={16} />View Markdown
      </button>
      {onOpenTab && <button type="button" onClick={() => choose(onOpenTab)}>
        <ExternalLink aria-hidden size={16} />Open in its own tab
      </button>}
    </div>}
  </div>;
}

export function ReaderSource({ source, onClose }: { source: string; onClose(): void }) {
  useEffect(() => bindModalEscapeDismissal(onClose), [onClose]);
  return createPortal(<DialogFrame title="Saved Markdown" panelClassName="lens-nerve-dialog nr-source"
    onClose={onClose} closeOnOverlayMouseDown><pre>{source}</pre></DialogFrame>, document.body);
}
