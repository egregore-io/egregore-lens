import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { CoverageScope } from "@/ui/extensions/host";
import { Button } from "@/ui/design/primitives";
import { DialogFrame } from "@/ui/design/patterns/frames";
import { bindModalEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import "./DocumentationCoverage.css";

const Coverage = lazy(() => import("./DocumentationCoverage"));

export function CoverageDoor({ scope }: { scope: CoverageScope }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = scope.ticket_id ? "Affected guides" : scope.slug ? "Contributing tickets" : "Documentation coverage";
  useEffect(() => {
    if (open) return bindModalEscapeDismissal(() => setOpen(false));
  }, [open]);
  return <>
    <Button ref={trigger} size="sm" variant="ghost" aria-haspopup="dialog" onClick={() => setOpen(true)}>{label}</Button>
    {open && <DialogFrame title={label} panelClassName="lens-nerve-dialog lens-coverage-dialog" placement="center"
      panelProps={{ onKeyDown: event => {
        // A ticket in OverlayHost takes priority at window level. Consume
        // the inner dialog's Escape while focus is still inside it.
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      } }}
      onClose={() => setOpen(false)} closeLabel="Close coverage" returnFocusTo={trigger.current} closeOnOverlayMouseDown>
      <Suspense fallback={<p role="status">Reading documentation records…</p>}>
        <Coverage key={JSON.stringify(scope)} scope={scope}/>
      </Suspense>
    </DialogFrame>}
  </>;
}
