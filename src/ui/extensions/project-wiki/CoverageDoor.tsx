import { lazy, Suspense, useRef, useState } from "react";
import type { CoverageScope } from "@/ui/extensions/host";
import { Button } from "@/ui/design/primitives";
import { DialogFrame } from "@/ui/design/patterns/frames";
import "./DocumentationCoverage.css";

const Coverage = lazy(() => import("./DocumentationCoverage"));

export function CoverageDoor({ scope }: { scope: CoverageScope }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const label = scope.ticket_id ? "Affected guides" : scope.slug ? "Contributing tickets" : "Documentation coverage";
  return <>
    <Button ref={trigger} size="sm" variant="ghost" aria-haspopup="dialog" onClick={() => setOpen(true)}>{label}</Button>
    {open && <DialogFrame title={label} kind="shows" size="large" panelClassName="lens-coverage-dialog"
      onClose={() => setOpen(false)} closeLabel="Close coverage" returnFocusTo={trigger.current} closeOnOverlayMouseDown>
      <Suspense fallback={<p role="status">Reading documentation records…</p>}>
        <Coverage key={JSON.stringify(scope)} scope={scope}/>
      </Suspense>
    </DialogFrame>}
  </>;
}
