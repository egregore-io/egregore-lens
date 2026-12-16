import { useState, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { PageHeader, StatePanel } from "./components/kit";
import { JobFilterBar, JobTable, filterJobs, noFilters, type Job, type JobFilters } from "./JobParts";

type LibraryProps = {
  projectName?: string;
  jobs: Job[] | null;
  targetLabels?: ReadonlyMap<string, string>;
  /** The All jobs | <project> tabs. */
  tabs: ReactNode;
  create(): void;
  inspect(id: string): void;
};

/** v5 Project job library: one project's jobs under the All jobs | project tabs. */
export function ProjectJobLibrary({ projectName, jobs, targetLabels, tabs, create, inspect }: LibraryProps) {
  const [filters, setFilters] = useState<JobFilters>(noFilters);
  const filtered = filters !== noFilters && (!!filters.kind || !!filters.agent || !!filters.query.trim());
  const shown = filterJobs(jobs ?? [], filters, targetLabels);
  return <>
    <PageHeader title="Job library" subtitle={`${projectName || "This project"} · Scheduled work`}
      actions={<Button variant="primary" onClick={create}><Plus size={16} aria-hidden="true" />New job</Button>} />
    {tabs}
    {jobs && <>
      <JobFilterBar jobs={jobs} filters={filters} change={setFilters} labels={targetLabels} />
      <JobTable label="Project jobs" jobs={shown} labels={targetLabels} open={job => inspect(job.id)}
        empty={filtered ? <StatePanel title="No jobs match." actions={<Button variant="outline" onClick={() => setFilters(noFilters)}>Clear filters</Button>} />
          : <StatePanel title="No jobs for this project." body="Use New job to schedule a reminder, run a script or start a watcher." />} />
    </>}
  </>;
}
