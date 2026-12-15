import { Check, ChevronDown, Clock3, UsersRound } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { Delivery, KindMark, Target } from "./LoopInspector";
import { humanJobName, humanResult, loopSchedule, loopTime, type LoopCandidate, type LoopRow } from "./loopsApi";

type Job = LoopRow | LoopCandidate;

export function ScheduleDial() {
  return <svg className="nxl-dial" viewBox="-160 -160 320 320" fill="none" stroke="currentColor" aria-hidden="true">
    {[56, 84, 112, 142].map(radius => <circle key={radius} r={radius} opacity={.48} />)}
    <circle r={119} strokeDasharray="1 4" />
    <circle r={89} strokeWidth={3} strokeLinecap="round" strokeDasharray="112 480" transform="rotate(-58)" />
    <circle r={142} strokeWidth={2} strokeDasharray="95 810" transform="rotate(116)" />
    {Array.from({ length: 60 }, (_, i) =>
      <path key={i} d={i % 5 ? "M0 -79v4" : "M0 -79v10"} transform={`rotate(${6 * i})`} />)}
    <path d="M-31 -19 0 0 42 -37" strokeWidth="3" strokeLinecap="round" />
    {[[0, 0], [-112, 0], [97, -56], [-71, 123]].map(([x,y]) =>
      <circle key={x} cx={x} cy={y} r="4" fill="currentColor" />)}
  </svg>;
}

export function AgentFilter({ agents, selected, choose, labels }: {
  agents: (string | null)[];
  selected: string | null | undefined;
  choose: (target: string | null | undefined) => void;
  labels?: ReadonlyMap<string, string>;
}) {
  return <DropdownMenu.Root>
    <DropdownMenu.Trigger className="nxl-agent-filter" data-filtered={selected !== undefined}>
      {selected === undefined ? <><UsersRound size={15} />All agents</> : <Target project name={selected} labels={labels} />}
      <ChevronDown size={14} />
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="nxl-menu nxl-agent-menu" aria-label="Filter by agent" align="end" sideOffset={5}>
        {[undefined, ...agents].map(name => <DropdownMenu.Item key={typeof name === "string" ? "target:" + name : String(name)} onSelect={() => choose(name)}>
          {name === undefined ? "All agents" : <Target project name={name} labels={labels} />}
          {selected === name && <Check aria-hidden="true" />}
        </DropdownMenu.Item>)}
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>;
}

// Expand unambiguous systemd/cron/directive schedule forms into natural cadence.
export function cadence(job: Job) {
  return loopSchedule(job.schedule);
}

export function ProjectJobSummary({ job, targetLabels }: { job: Job; targetLabels?: ReadonlyMap<string, string> }) {
  const managed = job.origin === "managed";
  const next = managed && job.enabled && job.next_run;
  const title = humanJobName(job);
  return <>
    <KindMark project kind={job.kind} />
    <span className="nxl-job-info" title={managed ? job.command : job.unit ? "Background service" : "Scheduled task"}>
      <b>{title}</b>
      <span className="nxl-job-meta">
        <Target project name={job.target} labels={targetLabels} />
        {managed ? <Delivery mode={job.delivery} /> : <span data-enabled={job.enabled}>
          {job.enabled === null ? "Unknown" : job.enabled ? "On" : "Off"}
        </span>}
        {managed && !job.enabled && <span>{job.enabled === null ? "Unknown" : "Paused"}</span>}
        {managed && job.scheduler === "in-process" && <span>Runs while Nexus is running</span>}
      </span>
      {job.attention && <span className="nxl-warn">{job.attention}</span>}
    </span>
    <span className="nxl-job-time">
      <span title={job.schedule ?? undefined}><Clock3 size={13} />{cadence(job)}</span>
      {next && <span title={next}>Next {loopTime(next)}</span>}
      {job.last_run ? <span title={job.last_run}>Last ran {loopTime(job.last_run)}{job.result && ` · ${humanResult(job.result)}`}</span>
        : managed && <span>Never ran</span>}
    </span>
  </>;
}
