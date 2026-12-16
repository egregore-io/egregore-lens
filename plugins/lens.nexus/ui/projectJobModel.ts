import { cadence } from "./ProjectJobs";
import { humanJobName, humanResult, humanTarget, loopTime, type LoopCandidate, type LoopRow } from "./loopsApi";

export type Job = LoopRow | LoopCandidate;
export const collections = { watcher: "Watchers", script: "Scripts", reminder: "Reminders" };

function jobStatus(job: Job) {
  if (job.enabled === false) return job.origin === "managed" ? "Paused" : "Off";
  if (job.attention) return "Needs attention";
  if (job.result) return humanResult(job.result);
  if (job.enabled === null) return "Unknown";
  return !job.last_run && job.origin === "managed" ? "Never ran" : "No result";
}

function shortSchedule(job: Job, full: string) {
  if (full.endsWith("s past each minute") || full.startsWith("Every minute at ")) return "Every minute";
  if (full.endsWith(" min past each hour") || full.startsWith("Every hour at ")) return "Hourly";
  if (job.origin === "systemd" && job.schedule === "*-*-* 00,06,12,18:00:00") return "Every 6 hours";
  return full.replace(/^Every (\d+) minutes$/, "Every $1 min");
}

export function projectJob(job: Job, targetLabels?: ReadonlyMap<string, string>) {
  const name = humanJobName(job);
  const schedule = cadence(job);
  const short = shortSchedule(job, schedule);
  const status = jobStatus(job);
  const last = loopTime(job.last_run);
  const type = collections[job.kind];
  const target = humanTarget(job.target, targetLabels).label;
  const search = [name, job.name, job.id, job.unit, type, target, job.target, job.schedule, schedule, short, last,
    status, job.result, job.attention, job.origin, job.origin === "managed" ? job.delivery : "read only"].join(" ").toLowerCase();
  return { job, name, schedule, short, status, last, target, type, search };
}

export type JobView = ReturnType<typeof projectJob>;
