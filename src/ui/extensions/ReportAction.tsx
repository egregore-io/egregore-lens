import { WorkWord } from "@/ui/design/motion/WorkWord";
import { useState } from "react";
import { useLensRuntimeOptional } from "../../runtime";
import { Button } from "../design/primitives";
import { FileChip } from "./host";

export const reportKinds = {
  report: "Report", technical: "Technical report", post_mortem: "Post-mortem",
  review_failure: "Review-failure report", stale_test: "Stale-test report", "24_hour": "24-hour report",
};

type Target = { projectId: string } | { itemId: string };

export type ReportKind = keyof typeof reportKinds;

/** Writes one report at a time. Null where Lens cannot write any. */
export function useBoardReport(target: Target, refresh?: () => void) {
  const generate = useLensRuntimeOptional()?.actionItems?.generateBoardReport;
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ path: string; warnings: string[] }>();
  const [failed, setFailed] = useState(false);
  if (!generate) return null;
  async function run(kind: ReportKind) {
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
  return { run, busy, result, failed };
}

export function ReportSaved({ path, warnings }: { path: string; warnings: string[] }) {
  return <div role="status">
    {warnings.map((warning, index) => <p key={index}>{warning}</p>)}
    <FileChip path={path} written={path} label={path.split("/").pop() || path} documentKind="report" />
  </div>;
}

export function ReportAction({ target, refresh }: { target: Target; refresh?(): void }) {
  const [kind, select] = useState<ReportKind>("report");
  const report = useBoardReport(target, refresh);
  if (!report) return null;
  const { run, busy, result, failed } = report;
  return <details>
    <summary>Report</summary>
    <select aria-label="Report type" value={kind} disabled={busy}
      onChange={event => select(event.target.value as ReportKind)}>
      {Object.entries(reportKinds).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
    <Button disabled={busy} size="sm" onClick={() => run(kind)}><WorkWord busy={busy} failed={failed} words={["Generate", "Generating…", "Generated"]} /></Button>
    {failed && <p role="alert">Could not generate report.</p>}
    {result && <ReportSaved {...result} />}
  </details>;
}
