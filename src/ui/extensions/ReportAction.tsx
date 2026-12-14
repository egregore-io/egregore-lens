import { useState } from "react";
import { useLensRuntimeOptional } from "../../runtime";
import { Button } from "../design/primitives";
import { FileChip } from "./host";

const kinds = {
  report: "Report", technical: "Technical report", post_mortem: "Post-mortem",
  review_failure: "Review-failure report", stale_test: "Stale-test report", "24_hour": "24-hour report",
};

type Target = { projectId: string } | { itemId: string };

export function ReportAction({ target, refresh }: { target: Target; refresh?(): void }) {
  const generate = useLensRuntimeOptional()?.actionItems?.generateBoardReport;
  const [kind, select] = useState<keyof typeof kinds>("report");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ path: string; warnings: string[] }>();
  const [failed, setFailed] = useState(false);
  if (!generate) return null;
  async function run() {
    if (!generate || busy) return;
    setBusy(true);
    setFailed(false);
    setResult(undefined);
    try {
      const saved = await generate({ ...target, kind });
      setResult(saved);
      refresh?.();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return <details>
    <summary>Report</summary>
    <select aria-label="Report type" value={kind} disabled={busy}
      onChange={event => select(event.target.value as keyof typeof kinds)}>
      {Object.entries(kinds).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
    <Button disabled={busy} size="sm" onClick={run}>{busy ? "Generating…" : "Generate"}</Button>
    {failed && <p role="alert">Could not generate report.</p>}
    {result && <div role="status">
      {result.warnings.map((warning, index) => <p key={index}>{warning}</p>)}
      <FileChip path={result.path} written={result.path} label={result.path.split("/").pop() || result.path} documentKind="report" />
    </div>}
  </details>;
}
