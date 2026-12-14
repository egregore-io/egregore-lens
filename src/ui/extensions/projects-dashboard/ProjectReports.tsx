import { useMemo, useState } from "react";
import { Button } from "../../design/primitives";
import { useProjectNerveIndex } from "../project-wiki/nerveIndex";
import { ReportAction } from "../ReportAction";

type Props = { projectId: string; open(slug: string): void; all?: boolean };

export function ProjectReports(props: Props) {
  return <ReportList key={props.projectId} {...props} />;
}

function ReportList({ projectId, open, all }: Props) {
  const [revision, reload] = useState(0);
  const reports = useProjectNerveIndex(projectId, revision, undefined, "reports").kinds.find(item => item.kind === "reports");
  const rows = useMemo(() => reports?.docs
    ? reports.docs.filter(doc => doc.project_id === projectId && doc.kind === "reports" && doc.slug)
      .sort((a, b) => b.updated_at - a.updated_at)
    : reports?.failed ? null : undefined, [projectId, reports]);
  const daily = rows?.find(doc => /24[-_ ]?(?:hour|hr|h)\b/i.test([doc.slug, doc.title, doc.metadata?.kind].join(" ")));
  const visible = all ? rows : daily ? [daily] : [];
  return <div>
    <ReportAction target={{ projectId }} refresh={() => reload(n => n + 1)} />
    {rows === null ? <p>Reports unavailable. <Button size="sm" onClick={() => reload(n => n + 1)}>Retry</Button></p>
      : !rows ? (all && <p>Loading reports…</p>)
      : all && !rows.length ? <p>No saved reports.</p>
      : visible?.map(doc => <div key={doc.slug}><Button variant="ghost" onClick={() => open(doc.slug)}>
        {!all && "Latest 24-hour report · "}{doc.title || doc.slug}
      </Button></div>)}
  </div>;
}
