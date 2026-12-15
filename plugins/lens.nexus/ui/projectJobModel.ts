import { cadence } from "./ProjectJobs";
import { humanJobName, humanResult, humanTarget, loopTime, type LoopCandidate, type LoopRow } from "./loopsApi";

export type Job = LoopRow | LoopCandidate;
export const collections = { watcher: "Watchers", script: "Scripts", reminder: "Reminders" };
export const columns = { name: "Job", type: "Type", schedule: "Schedule", target: "Target", last: "Last run", status: "Status" };
export type SortKey = keyof typeof columns;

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

export function collectionSummary(rows: JobView[]) {
  if (!rows.length) return "No jobs";
  const counts = new Map<string, number>();
  for (const row of rows) {
    const label = row.job.attention ? "need attention" : row.status.toLowerCase();
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const terms = [...counts].sort(([a], [b]) => Number(a === "no result") - Number(b === "no result")).map(([key, count]) => {
    const label = key === "succeeded" || key === "success" ? "succeeded" : key === "no result" ? "without a result"
      : key === "need attention" && count === 1 ? "needs attention" : key;
    return count + " " + label;
  });
  return terms.join(" · ");
}

// Keep unsupported cron/calendar expressions verbatim and sort them after known intervals.
function interval(row: JobView) {
  if (row.job.schedule === null) return 0;
  if (row.job.origin === "cron") return Infinity;
  if (row.short === "Every minute") return 1;
  if (row.short === "Every 6 hours") return 360;
  if (row.short === "Hourly" || row.short === "Every hour") return 60;
  const minutes = /^Every (\d+) min$/.exec(row.short);
  if (minutes) return Number(minutes[1]);
  if (row.schedule.startsWith("Daily at ")) return 1440 / row.schedule.split(", ").length;
  return ({ daily: 1440, weekly: 10080, monthly: 43200 } as Record<string, number>)[row.job.schedule] ?? Infinity;
}

export function compareJobs(a: JobView, b: JobView, key: SortKey, descending: boolean) {
  const direction = descending ? -1 : 1;
  if (key === "schedule") {
    const left = interval(a), right = interval(b);
    if (left !== right) return left === Infinity ? 1 : right === Infinity ? -1 : direction * (left - right);
  }
  if (key === "last") {
    const left = Date.parse(a.job.last_run ?? "");
    const right = Date.parse(b.job.last_run ?? "");
    if (!Number.isFinite(left) || !Number.isFinite(right)) return Number.isFinite(right) ? 1 : Number.isFinite(left) ? -1 : 0;
    return direction * (left - right);
  }
  return direction * a[key].localeCompare(b[key], undefined, { numeric: true, sensitivity: "base" });
}
