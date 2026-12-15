import { useMemo, useState } from "react";
import { CodeXml, RotateCcw } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { PageSourcePreview } from "./PageSourcePreview";
import { DiffLines } from "./components/Evidence";
import { parsePage } from "./pageFormat/parse";
import { historyComparison } from "./historyComparison";
import type { PageHistoryDoorProps } from "./pageSlots";
import "./HistoryComparison.css";

export function HistoryComparison({ previous, current, verified, busy, restore }: {
  previous: string;
  current: NonNullable<PageHistoryDoorProps["current"]>;
  verified: boolean;
  busy: boolean;
  restore(content: string, hash: string): Promise<void>;
}) {
  const [source, showSource] = useState(false);
  const { source: latest, sha256, blocked } = current;
  const comparison = useMemo(() => {
    const delta = historyComparison(previous, latest);
    return {
      ...delta,
      before: { page: parsePage(previous).page, comparison: { source: previous, changed: delta.removed } },
      after: { page: parsePage(latest).page, comparison: { source: latest, changed: delta.added } },
    };
  }, [previous, latest]);
  const hash = sha256 && /^[a-f0-9]{64}$/.test(sha256) ? sha256 : null;
  const reason = !verified ? "A complete, verified version is required to restore."
    : !hash ? "Reload the current page before restoring." : blocked;
  return <div className="lens-history-comparison">
    <div className="lens-history-pair">
      <div>
        <PageSourcePreview {...comparison.before} label="Previous" />
        {current.restore && <Button size="sm" variant="ghost"
          disabled={busy || Boolean(reason)}
          onClick={() => { if (hash && !reason && !busy) void restore(previous, hash); }}>
          <RotateCcw className="lens-page-icon" aria-hidden="true" />
          Restore as new revision
        </Button>}
      </div>
      <div>
        <PageSourcePreview {...comparison.after} label="Current" />
        <Button size="sm" variant="ghost" aria-expanded={source} onClick={() => showSource(value => !value)}>
          <CodeXml className="lens-page-icon" aria-hidden="true" />
          {source ? "Hide source" : "Inspect source"}
        </Button>
      </div>
    </div>
    {source && <pre>{latest}</pre>}
    {current.restore && !busy && reason && <p role="status">{reason}</p>}
    <h3>Markdown diff</h3>
    <small>From line {comparison.startLine}{comparison.grouped && " · Large change shown as one replacement"}</small>
    <DiffLines lines={comparison.lines} />
    {comparison.omitted > 0 && <small>{comparison.omitted} more lines. Inspect the sources to see the complete text.</small>}
  </div>;
}
