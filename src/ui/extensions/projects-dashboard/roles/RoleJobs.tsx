import { useState, type FormEvent } from "react";
import { Bell, Plus, Repeat, X } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives/overlays";
import {
  addRoleJob,
  createRoleJob,
  jobInfo,
  removeRoleJob,
  setRoleJobRun,
  type ProjectRoleSetup,
  type RoleJob,
  type RoleJobKind,
  type RoleJobRun,
} from "@/ui/extensions/host";
import { SectionHead } from "./RoleParts";

const RUN_OPTIONS: readonly [RoleJobRun, string, string][] = [
  ["each", "Each agent", "Every agent with this role runs its own copy"],
  ["one", "One agent", "It runs once. One agent of the role gets it."],
];

export function JobKindIcon({ kind }: { kind: RoleJobKind }) {
  return kind === "notice"
    ? <Bell size={13} className="lens-roles-row-icon" aria-hidden="true" />
    : <Repeat size={13} className="lens-roles-row-icon" aria-hidden="true" />;
}

function kindLabel(kind: RoleJobKind) {
  return kind === "notice" ? "Notice" : "Routine";
}

function JobPicker({
  projectId,
  roleId,
  roleLabel,
  catalogue,
  linked,
}: {
  projectId: string;
  roleId: string;
  roleLabel: string;
  catalogue: readonly RoleJob[];
  linked: readonly string[];
}) {
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<RoleJobKind>("routine");
  const [when, setWhen] = useState("");
  const [error, setError] = useState<string | null>(null);
  const left = catalogue.filter((job) => !linked.includes(job.name));

  function close(next: boolean) {
    setOpen(next);
    if (!next) {
      setCreating(false);
      setError(null);
    }
  }

  function create(event: FormEvent) {
    event.preventDefault();
    try {
      createRoleJob(projectId, roleId, { name, kind, when }, roleLabel);
      setName("");
      setWhen("");
      close(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <Popover open={open} onOpenChange={close}>
      <PopoverTrigger asChild>
        <Button size="sm" variant="outline"><Plus size={12} aria-hidden="true" /> Add job</Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="lens-roles-pop" aria-label={creating ? `Create a job for ${roleLabel}` : "Add from Jobs"}>
        {creating ? (
          <form className="lens-roles-job-form" onSubmit={create}>
            <div className="lens-roles-pop-title">Create a job for {roleLabel}</div>
            <input
              className="lens-roles-input"
              aria-label="Job name"
              placeholder="name, e.g. check-open-prs"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            <div className="lens-roles-seg" role="radiogroup" aria-label="Kind">
              {(["routine", "notice"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={kind === option}
                  className="lens-roles-seg-opt"
                  onClick={() => setKind(option)}
                >
                  {kindLabel(option)}
                </button>
              ))}
            </div>
            <input
              className="lens-roles-input"
              aria-label={kind === "notice" ? "Trigger" : "Schedule"}
              placeholder={kind === "notice" ? "trigger, e.g. when a PR opens" : "schedule, e.g. every hour"}
              value={when}
              onChange={(event) => setWhen(event.target.value)}
            />
            {error ? <p className="lens-roles-error" role="alert">{error}</p> : null}
            <p className="lens-roles-pop-note">It is saved in this project's jobs and runs as whoever holds the role.</p>
            <div className="lens-roles-pop-foot">
              <Button size="xs" variant="quiet" type="button" onClick={() => setCreating(false)}>Back</Button>
              <Button size="xs" variant="primary" type="submit">Create</Button>
            </div>
          </form>
        ) : (
          <>
            <div className="lens-roles-pop-title">Add from Jobs</div>
            {left.length === 0 ? (
              <p className="lens-roles-pop-note">No other job in this project.</p>
            ) : (
              <div className="lens-roles-pop-list" role="list">
                {left.map((job) => (
                  <button
                    key={job.name}
                    type="button"
                    role="listitem"
                    className="lens-roles-pop-row"
                    onClick={() => {
                      addRoleJob(projectId, roleId, job.name);
                      close(false);
                    }}
                  >
                    <JobKindIcon kind={job.kind} />
                    <span className="lens-roles-mono">{job.name}</span>
                    <em>{job.when || (job.kind === "notice" ? "Continuous watcher" : "")}</em>
                  </button>
                ))}
              </div>
            )}
            <div className="lens-roles-pop-sep" />
            <button type="button" className="lens-roles-pop-row" onClick={() => setCreating(true)}>
              <Plus size={12} aria-hidden="true" />
              <span>Create a job…</span>
            </button>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** The Jobs a role brings in this project, each set to run for every holder
 *  or once for one holder of the role. */
export function RoleJobsSection({
  projectId,
  projectName,
  roleId,
  roleLabel,
  setup,
  catalogue,
}: {
  projectId: string;
  projectName: string;
  roleId: string;
  roleLabel: string;
  setup: ProjectRoleSetup;
  catalogue: readonly RoleJob[];
}) {
  return (
    <>
      <SectionHead title={`Jobs this role brings in ${projectName}`} count={setup.jobs.length}>
        <JobPicker
          projectId={projectId}
          roleId={roleId}
          roleLabel={roleLabel}
          catalogue={catalogue}
          linked={setup.jobs.map((job) => job.name)}
        />
      </SectionHead>
      {setup.jobs.length === 0 ? (
        <p className="lens-roles-empty">This role brings no jobs.</p>
      ) : (
        <ul className="lens-roles-rows" aria-label={`Jobs this role brings in ${projectName}`}>
          {setup.jobs.map((link) => {
            const job = jobInfo(catalogue, link.name);
            return (
              <li key={link.name} className="lens-roles-row lens-roles-job">
                <JobKindIcon kind={job.kind} />
                <div className="lens-roles-row-mid">
                  <span className="lens-roles-row-title lens-roles-mono">{job.name}</span>
                  {job.summary ? <span className="lens-roles-row-sub">{job.summary}</span> : null}
                </div>
                <span className="lens-roles-job-when" title={job.kind === "notice" ? "A notice fires on a trigger" : "A routine runs on a schedule"}>
                  <span className="lens-roles-tag">{kindLabel(job.kind)}</span>
                  {job.when || (job.known ? (job.kind === "notice" ? "Continuous watcher" : "") : "not in this project's jobs")}
                </span>
                <span className="lens-roles-seg" role="group" aria-label={`Who runs ${job.name}`}>
                  {RUN_OPTIONS.map(([value, label, tip]) => (
                    <button
                      key={value}
                      type="button"
                      className="lens-roles-seg-opt"
                      aria-pressed={link.run === value}
                      title={tip}
                      onClick={() => setRoleJobRun(projectId, roleId, link.name, value)}
                    >
                      {label}
                    </button>
                  ))}
                </span>
                <Button
                  size="icon-xs"
                  variant="quiet"
                  aria-label={`Stop bringing ${job.name}`}
                  title="Stop bringing this job. It stays in Jobs."
                  onClick={() => removeRoleJob(projectId, roleId, link.name)}
                >
                  <X size={12} aria-hidden="true" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <p className="lens-roles-note">
        A job attaches to an agent when it takes this role and detaches when it leaves it. An agent's own jobs are
        not touched. <b>Each agent</b>: every holder runs its own copy. <b>One agent</b>: it runs once, for one holder
        of the role.
      </p>
    </>
  );
}
