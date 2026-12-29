import type { NexusSnapshot } from "./store";
import { useCallback, useEffect, useRef, useState } from "react";
import { createChangeSignal } from "./changeSignal";
import { emitNexusPluginLog } from "./chatStreamLog";

export type LoopScheduler = "systemd" | "in-process";
export type LoopKind = "reminder" | "script" | "watcher";
export type LoopOwnerKind = "person" | "agent" | "system";

export type LoopDraft = {
  name: string;
  kind: LoopKind;
  target: string | null;
  delivery: "quiet" | "wake";
  schedule: string | null;
  command: string;
  project: string | null;
  owner_kind?: LoopOwnerKind | null;
  owner_id?: string | null;
  allowed_actors?: string[];
  working_dir?: string | null;
  adopted_from?: string | null;
  /** IANA zone the schedule runs in; unset runs in the machine's zone. */
  timeZone?: string | null;
  /** mon..sun when the schedule repeats on chosen days; null clears them. */
  weekdays?: string[] | null;
};

/** The words a job command refuses with, when they are ones the operator can act on. */
export const JOB_ERROR_TEXTS = [
  "Owner is not a known agent",
  "You can't adopt this job for that owner",
  "Unknown time zone",
  "Unknown weekday",
  "Choose at least one day",
] as const;

export function jobErrorText(err: unknown): string | null {
  const text = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return JOB_ERROR_TEXTS.find((known) => text.includes(known)) ?? null;
}

export type LoopRow = LoopDraft & {
  id: string;
  scheduler: LoopScheduler;
  made_by: string;
  origin: "managed";
  unit: string | null;
  enabled: boolean | null;
  last_run: string | null;
  next_run: string | null;
  result: string | null;
  attention: string | null;
  changed_at: string | null;
  can_manage?: boolean;
  /** Who really made it. Null for a loop from before Lens recorded this. */
  created_by?: { kind: LoopOwnerKind | "unknown"; id: string; name?: string | null } | null;
  program_name?: string;
  program_sha256?: string | null;
  /** Registered loops act with the operator's authority; plain ones only as themselves. */
  authority?: LoopAuthority;
  authority_reason?: string | null;
} & Partial<RunningFacts>;

export type LoopAuthority = "registered" | "plain" | "unknown";
export type LoopReceipt = { id: string; authority?: LoopAuthority; authority_reason?: string | null };

export const AUTHORITY_WORDS: Record<LoopAuthority, { label: string; meaning: string }> = {
  registered: { label: "Registered", meaning: "Runs with your authority." },
  plain: { label: "Plain system", meaning: "Runs as itself, without your authority." },
  unknown: { label: "Not known", meaning: "Nexus is not available." },
};

/** Whether a program runs, since when, and whether it watches and tells. */
export type RunningFacts = {
  running: boolean | null;
  since: string | null;
  /** False for an always-on program that simply runs for its own work. */
  listens: boolean | null;
};

export type LoopCandidate = Pick<LoopRow, "id" | "name" | "kind" | "target" | "schedule" | "unit" | "enabled" | "last_run" | "next_run" | "result" | "attention" | "owner_kind" | "owner_id"> & {
  origin: "systemd" | "cron";
} & Partial<FoundJobFacts & RunningFacts>;

/** One message a job really sent. `arrived` is null when Nexus does not say. */
export type JobMessage = { at: string; text: string; arrived: boolean | null };

/** What a found job declares about itself and what it sent; missing stays null. */
export type FoundJobFacts = {
  description: string | null;
  source_label: string | null;
  condition: string | null;
  script: string | null;
  /** Whom it tells: its target, nobody, or somebody its program does not name. */
  tells: "target" | "nobody" | "unknown" | null;
  pushed_24h: number | null;
  /** When each of them went out, newest first. */
  pushed_at?: string[] | null;
  messages: JobMessage[] | null;
};

export type LoopEntry = { at: string; result: string; message: string };
export type LoopsList = { companion_ready: boolean; scheduler: LoopScheduler; loops: LoopRow[]; candidates: LoopCandidate[] };
export type LoopsBackend = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
};

type ListState = { scope: string; data: LoopsList | null; globalData: LoopsList | null; error: string };
type GlobalScan = { scope: string; epoch: number };
type GlobalSnapshot = { scope: string; epoch: number; result: LoopsList | null };

function isLoopsList(value: unknown): value is LoopsList {
  return Boolean(
    value && typeof value === "object" && Array.isArray((value as LoopsList).loops) && Array.isArray((value as LoopsList).candidates),
  );
}

const loopsChanged = createChangeSignal();
const loopsScopeCache = new Map<string, { data: LoopsList; globalData: LoopsList | null }>();

/** Push signal from the Nexus plugin backend when local jobs/loops change. */
export function notifyLoopsChanged(): void {
  loopsChanged.notify();
}

export function subscribeLoopsChanged(listener: () => void): () => void {
  return loopsChanged.subscribe(listener);
}

export function resetLoopsCacheForTest(): void {
  loopsScopeCache.clear();
}

export function useLoopsList(backend: LoopsBackend, projectId?: string, targets: readonly string[] = [], gatewayUrl?: string, includeGlobal = true) {
  const scope = JSON.stringify([projectId ?? null, projectId ? [...new Set(targets)].sort() : [], projectId ? gatewayUrl ?? null : null, includeGlobal]);
  const [state, setState] = useState<ListState | null>(() => {
    const cached = loopsScopeCache.get(scope);
    return cached ? { scope, data: cached.data, globalData: cached.globalData, error: "" } : null;
  });
  const generation = useRef(0);
  const scopeEpoch = useRef(0);
  const inFlightScoped = useRef(false);
  const pendingRescan = useRef(false);
  const inFlightGlobal = useRef<GlobalScan | null>(null);
  const latestGlobal = useRef<GlobalSnapshot | null>(null);

  const refresh = useCallback(async () => {
    if (inFlightScoped.current) {
      pendingRescan.current = true;
      return;
    }
    inFlightScoped.current = true;
    pendingRescan.current = false;
    const request = ++generation.current;
    const epoch = scopeEpoch.current;
    const [project, linkedTargets, gateway] = JSON.parse(scope) as [string | null, string[], string | null];

    const scopedPromise = backend.invoke<LoopsList>(
      "loops_list",
      project ? { project, targets: linkedTargets, ...(gateway ? { gatewayUrl: gateway } : {}) } : {},
    );

    // Optional unscoped machine catalog read runs independently so a slow or
    // failing secondary scan never blocks available project rows. Coalesce
    // while a same-scope scan is already pending so hung scans never pile up,
    // and clear stale global rows whenever a refresh scan fails or is invalid.
    if (project && includeGlobal) {
      const pending = inFlightGlobal.current;
      if (!pending || pending.scope !== scope || pending.epoch !== epoch) {
        const scan: GlobalScan = { scope, epoch };
        inFlightGlobal.current = scan;
        const finishGlobal = (nextGlobal: LoopsList | null) => {
          if (inFlightGlobal.current === scan) inFlightGlobal.current = null;
          if (epoch !== scopeEpoch.current) return;
          latestGlobal.current = { scope, epoch, result: nextGlobal };
          setState(old => (old?.scope === scope ? { ...old, globalData: nextGlobal } : old));
        };
        try {
          void Promise.resolve(backend.invoke<LoopsList>("loops_list", {})).then(
            res => finishGlobal(isLoopsList(res) ? res : null),
            (error: unknown) => {
              emitNexusPluginLog({
                component: "lens.nexus.loops",
                event: "loops.list.refresh_failed",
                level: "warn",
                outcome: "fail",
                summary: `global loops list refresh failed: ${error instanceof Error ? error.message : String(error)}`,
                data: { scope: "global" },
              });
              finishGlobal(null);
            },
          );
        } catch (error) {
          emitNexusPluginLog({
            component: "lens.nexus.loops",
            event: "loops.list.refresh_failed",
            level: "warn",
            outcome: "fail",
            summary: `global loops list invoke threw: ${error instanceof Error ? error.message : String(error)}`,
            data: { scope: "global" },
          });
          finishGlobal(null);
        }
      }
    }

    try {
      const data = await scopedPromise;
      if (!isLoopsList(data)) throw new Error("Invalid loops list");
      if (request === generation.current && epoch === scopeEpoch.current) {
        const latest = latestGlobal.current;
        const globalData = project && latest && latest.scope === scope && latest.epoch === epoch
          ? latest.result
          : null;
        loopsScopeCache.set(scope, { data, globalData });
        setState({ scope, data, globalData, error: "" });
      }
    } catch (error) {
      emitNexusPluginLog({
        component: "lens.nexus.loops",
        event: "loops.list.refresh_failed",
        level: "warn",
        outcome: "fail",
        summary: `loops list refresh failed (scope=${scope}): ${error instanceof Error ? error.message : String(error)}`,
        data: { scope },
      });
      if (request === generation.current && epoch === scopeEpoch.current) {
        if (!project) loopsScopeCache.delete(scope);
        setState(old => ({
          scope,
          // The machine-wide Jobs view's catalog IS the main list: a failed or
          // invalid machine scan clears its rows (no stale delete/edit), as
          // the project page's Global group always did.
          data: project && old?.scope === scope ? old.data : null,
          globalData: old?.scope === scope ? old.globalData : null,
          error: "Could not refresh jobs from this machine.",
        }));
      }
    } finally {
      if (epoch === scopeEpoch.current) {
        inFlightScoped.current = false;
        if (pendingRescan.current) {
          pendingRescan.current = false;
          void refresh();
        }
      }
    }
  }, [backend, scope, includeGlobal]);

  // Event-driven refresh (no 30 s background polling timer). Loads once
  // on mount/scope change, then refreshes on pushed `loops_changed` events or
  // when the window returns to visible.
  useEffect(() => {
    if (document.visibilityState !== "hidden") void refresh();
    const onChanged = () => {
      if (document.visibilityState !== "hidden") void refresh();
    };
    const unsubscribe = subscribeLoopsChanged(onChanged);
    document.addEventListener("visibilitychange", onChanged);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", onChanged);
      generation.current++;
      scopeEpoch.current++;
      inFlightScoped.current = false;
      pendingRescan.current = false;
      inFlightGlobal.current = null;
      latestGlobal.current = null;
    };
  }, [refresh]);

  const cachedForScope = state?.scope === scope ? null : loopsScopeCache.get(scope) ?? null;
  return {
    data: state?.scope === scope ? state.data : (cachedForScope?.data ?? null),
    globalData: state?.scope === scope ? state.globalData : (cachedForScope?.globalData ?? null),
    error: state?.scope === scope ? state.error : "",
    refresh,
  };
}

export function loopTime(stamp: string | null) {
  if (!stamp) return "—";
  const date = new Date(stamp);
  if (Number.isNaN(date.getTime())) return stamp;
  const sameDay = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(undefined, {
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
    hour: "2-digit", minute: "2-digit",
  });
}

const WEEKDAY_NAMES: Record<string, string> = {
  mon: "Mondays", tue: "Tuesdays", wed: "Wednesdays", thu: "Thursdays",
  fri: "Fridays", sat: "Saturdays", sun: "Sundays",
  "0": "Sundays", "7": "Sundays", "1": "Mondays", "2": "Tuesdays",
  "3": "Wednesdays", "4": "Thursdays", "5": "Fridays", "6": "Saturdays",
};

function formatDurationUnit(amount: number, unit: string): string {
  const norm = unit.toLowerCase();
  if (norm === "s" || norm === "sec" || norm === "secs" || norm === "second" || norm === "seconds") {
    return amount === 1 ? "Every second" : `Every ${amount} seconds`;
  }
  if (norm === "m" || norm === "min" || norm === "mins" || norm === "minute" || norm === "minutes") {
    return amount === 1 ? "Every minute" : `Every ${amount} minutes`;
  }
  if (norm === "h" || norm === "hr" || norm === "hrs" || norm === "hour" || norm === "hours") {
    return amount === 1 ? "Every hour" : `Every ${amount} hours`;
  }
  if (norm === "d" || norm === "day" || norm === "days") {
    return amount === 1 ? "Every day" : `Every ${amount} days`;
  }
  return `Every ${amount} ${unit}`;
}

export function loopSchedule(schedule: string | null | undefined): string {
  if (schedule === null || schedule === undefined) return "Always on";
  const value = schedule.trim();
  if (!value) return "";
  const names: Record<string, string> = {
    hourly: "Every hour", daily: "Every day", weekly: "Every week", monthly: "Every month",
    "@hourly": "Every hour", "@daily": "Every day", "@midnight": "Every day",
    "@weekly": "Every week", "@monthly": "Every month", "@reboot": "On startup",
  };
  if (names[value.toLowerCase()]) return names[value.toLowerCase()]!;

  // Raw systemd ini directives (e.g. OnCalendar=..., OnUnitActiveSec=5min, OnBootSec=2min)
  const onCal = /^OnCalendar\s*=\s*(.+)$/i.exec(value);
  if (onCal) return loopSchedule(onCal[1]);
  const onSec = /^On(?:Unit)?ActiveSec\s*=\s*(\d+)\s*([a-z]+)$/i.exec(value);
  if (onSec) return formatDurationUnit(Number(onSec[1]), onSec[2]!);
  const onBoot = /^OnBootSec\s*=\s*(\d+)\s*([a-z]+)$/i.exec(value);
  if (onBoot) return `After startup (${onBoot[1]}${onBoot[2]})`;

  // Systemd OnCalendar expressions
  const everyMinStep = /^(?:\*-\*-\*\s+)?\*:0\/(\d+):00$/.exec(value);
  if (everyMinStep) {
    const step = Number(everyMinStep[1]);
    return step === 1 ? "Every minute" : `Every ${step} minutes`;
  }
  const seconds = /^\*-\*-\* \*:\*:([0-5]\d)$/.exec(value);
  if (seconds) return "Every minute";
  const everyHours = /^(?:\*-\*-\*\s+)?0{1,2}\/(\d+):([0-5]\d)(?::00)?$/.exec(value);
  if (everyHours) {
    const every = formatDurationUnit(Number(everyHours[1]), "hours");
    return everyHours[2] === "00" ? every : `${every} at :${everyHours[2]}`;
  }
  if (value === "*-*-* 00,06,12,18:00:00") return "Every 6 hours";
  if (value === "*-*-* 00,12:00:00") return "Every 12 hours";
  const daily = /^\*-\*-\* ((?:[01]\d|2[0-3])(?:,(?:[01]\d|2[0-3]))*):([0-5]\d):00$/.exec(value);
  if (daily) return "Daily at " + daily[1]!.split(",").map(hour => hour + ":" + daily[2]).join(", ");
  const hourly = /^\*-\*-\* \*:([0-5]\d):00$/.exec(value);
  if (hourly) return hourly[1] === "00" ? "Every hour" : `Every hour at :${hourly[1]}`;
  if (value === "*-*-* *:00,15,30,45:00") return "Every 15 minutes";
  if (value === "*-*-* *:00,30:00") return "Every 30 minutes";
  const weekly = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)(?:\s+\*-\*-\*)?\s+([01]?\d|2[0-3]):([0-5]\d)(?::00)?$/i.exec(value);
  if (weekly) {
    const day = WEEKDAY_NAMES[weekly[1]!.toLowerCase()] ?? weekly[1];
    return `${day} at ${weekly[2]!.padStart(2, "0")}:${weekly[3]}`;
  }
  const bareTime = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (bareTime) return `Daily at ${bareTime[1]!.padStart(2, "0")}:${bareTime[2]}`;

  // Standard 5-field cron expressions (m h dom mon dow)
  const cron = value.split(/\s+/);
  if (cron.length === 5) {
    const [min, hr, dom, mon, dow] = cron as [string, string, string, string, string];
    if (dom === "*" && mon === "*") {
      if (dow === "*") {
        if (min === "*" && hr === "*") return "Every minute";
        const minStep = /^\*\/(\d+)$/.exec(min);
        if (minStep && hr === "*") {
          const n = Number(minStep[1]);
          return n === 1 ? "Every minute" : `Every ${n} minutes`;
        }
        const hrStep = /^\*\/(\d+)$/.exec(hr);
        if (min === "0" && hrStep) {
          const n = Number(hrStep[1]);
          return n === 1 ? "Every hour" : `Every ${n} hours`;
        }
        if (/^\d+$/.test(min) && hr === "*") {
          const m = Number(min);
          return m === 0 ? "Every hour" : `${m} min past each hour`;
        }
        if (/^\d+$/.test(min) && /^\d+$/.test(hr)) {
          return `Daily at ${hr.padStart(2, "0")}:${min.padStart(2, "0")}`;
        }
      } else if (/^\d+$/.test(min) && /^\d+$/.test(hr)) {
        const day = WEEKDAY_NAMES[dow.toLowerCase()];
        if (day) return `${day} at ${hr.padStart(2, "0")}:${min.padStart(2, "0")}`;
      }
    }
  }
  return value;
}

export function humanKind(kind: LoopKind): string {
  return kind === "reminder" ? "Reminder" : kind === "script" ? "Script" : "Watcher";
}

export function humanResult(result: string | null | undefined): string {
  if (!result) return "No result";
  const key = result.trim().toLowerCase();
  const map: Record<string, string> = {
    success: "Succeeded",
    succeeded: "Succeeded",
    failed: "Failed",
    "exit-code": "Failed",
    signal: "Failed",
    "core-dump": "Failed",
    protocol: "Failed",
    watchdog: "Failed",
    timeout: "Timed out",
    "oom-kill": "Ran out of memory",
    "start-limit-hit": "Paused after repeated failures",
    resources: "Failed",
    listening: "Listening",
    running: "Running",
    starting: "Starting",
    stopping: "Stopping",
    stopped: "Stopped",
    interrupted: "Interrupted",
  };
  if (map[key]) return map[key]!;
  const cleaned = key.replace(/[-_]+/g, " ");
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function humanEntryMessage(message: string | null | undefined): string {
  if (!message) return "";
  const trimmed = message.trim();
  const map: Record<string, string> = {
    "Run success.": "Completed successfully",
    "Run failed.": "Run failed",
    "Run stopped.": "Stopped",
    "Run started.": "Started",
    "Could not start run.": "Could not start",
    "Worker stopped during run.": "Interrupted when the background scheduler stopped",
  };
  return map[trimmed] ?? trimmed;
}

export function humanScheduler(origin: string, scheduler?: LoopScheduler): string {
  if (origin === "managed" && scheduler === "in-process") return "Runs while Nexus is running";
  if (origin === "cron") return "Scheduled task";
  return "Background service";
}

export function humanTarget(
  target: string | null | undefined,
  labels?: ReadonlyMap<string, string>,
): { label: string; kind: "agent" | "thread" | "none"; seed: string; raw: string } {
  if (!target || !target.trim()) {
    return { label: "No agent", kind: "none", seed: "", raw: "" };
  }
  const raw = target.trim();
  const mapped = labels?.get(raw);
  if (raw.startsWith("thread:")) {
    const rest = raw.slice(7);
    const label = mapped ?? (rest ? `#${rest}` : "Thread");
    return { label, kind: "thread", seed: rest || label, raw };
  }
  if (raw.startsWith("agent:")) {
    const rest = raw.slice(6);
    if (mapped) return { label: mapped, kind: "agent", seed: mapped, raw };
    if (/^(?:a_s_|agt_)[a-z0-9]+$/i.test(rest)) {
      return { label: "Agent", kind: "agent", seed: rest, raw };
    }
    return { label: rest || "Agent", kind: "agent", seed: rest || "agent", raw };
  }
  if (mapped) return { label: mapped, kind: "agent", seed: mapped, raw };
  if (/^(?:a_s_|agt_)[a-z0-9]+$/i.test(raw)) {
    return { label: "Agent", kind: "agent", seed: raw, raw };
  }
  return { label: raw, kind: "agent", seed: raw, raw };
}

export function canonicalTargetKey(
  target: string | null | undefined,
  labels?: ReadonlyMap<string, string>,
): string {
  const resolved = humanTarget(target, labels);
  if (resolved.kind === "none") return "";
  if (resolved.kind === "thread") return `thread:${resolved.seed.toLowerCase()}`;
  return `agent:${resolved.label.toLowerCase()}`;
}

export function humanOwner(
  job: Pick<LoopRow | LoopCandidate, "owner_kind" | "owner_id" | "target">,
  labels?: ReadonlyMap<string, string>,
): string {
  if (job.owner_kind === "system") return "System";
  if (job.owner_kind === "person") return "You";
  if (job.owner_kind === "agent" && job.owner_id) {
    return humanTarget(`agent:${job.owner_id}`, labels).label;
  }
  const resolved = humanTarget(job.target, labels);
  if (resolved.kind === "none") return "System";
  if (resolved.kind === "thread") return "You";
  return resolved.label;
}

export function humanMadeBy(madeBy: string | null | undefined): string {
  const value = (madeBy ?? "").trim();
  return value && value.toLowerCase() !== "unknown" ? value : "Not recorded";
}

/** Words in the name of a service that are written in their own way. */
const SPELLED: Readonly<Record<string, string>> = { pm: "PM", pr: "PR", erp: "ERP", linkedin: "LinkedIn" };

export function humanJobName(job: Pick<LoopRow | LoopCandidate, "name" | "origin" | "kind" | "target">): string {
  if (job.origin === "cron") {
    const stem = job.name.replace(/\.(?:sh|py|js|mjs)$/i, "");
    if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/i.test(stem)) {
      const words = stem.split(/[-_]+/);
      if (words.length > 1 && (words[0]?.toLowerCase() === "nexus" || words[0]?.toLowerCase() === "lens")) words.shift();
      const joined = words.join(" ");
      return joined.charAt(0).toUpperCase() + joined.slice(1);
    }
    return stem || job.name;
  }
  if (job.origin !== "systemd" || !/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(job.name)) return job.name;
  const words = job.name.split("-");
  const target = job.target?.replace(/^agent:/, "").toLowerCase();
  if (words.length > 1 && words[words.length - 1] === target) words.pop();
  if (words.length > 2 && (words[0] === target || words[0] === "nexus" || words[0] === "lens")) words.shift();
  if (words.length > 1 && words[words.length - 1] === job.kind) words.pop();
  const joined = words.map(word => SPELLED[word] ?? word).join(" ");
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}


/** A cached roster is display evidence, never a source of new wake-target suggestions. */
export function loopTargetGateway(snapshot: NexusSnapshot): string | undefined {
  return snapshot.status?.connected === true && !snapshot.gatewayOffline &&
    snapshot.sourceEpoch === snapshot.rosterEpoch && !snapshot.errors.members && !snapshot.errors.threads
    ? snapshot.status.gatewayUrl ?? undefined : undefined;
}
