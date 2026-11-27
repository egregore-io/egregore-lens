import type { NexusSnapshot } from "./store";
import { useCallback, useEffect, useRef, useState } from "react";

export type LoopScheduler = "systemd" | "in-process";
export type LoopKind = "reminder" | "script" | "watcher";

export type LoopDraft = {
  name: string;
  kind: LoopKind;
  target: string | null;
  delivery: "quiet" | "wake";
  schedule: string | null;
  command: string;
  project: string | null;
};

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
};

export type LoopCandidate = Pick<LoopRow, "id" | "name" | "kind" | "target" | "schedule" | "unit" | "enabled" | "last_run" | "next_run" | "result" | "attention"> & {
  origin: "systemd" | "cron";
};

export type LoopEntry = { at: string; result: string; message: string };
export type LoopsList = { companion_ready: boolean; scheduler: LoopScheduler; loops: LoopRow[]; candidates: LoopCandidate[] };
export type LoopsBackend = {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
};

type ListState = { scope: string; data: LoopsList | null; globalData: LoopsList | null; error: string };

function isLoopsList(value: unknown): value is LoopsList {
  return Boolean(
    value && typeof value === "object" && Array.isArray((value as LoopsList).loops) && Array.isArray((value as LoopsList).candidates),
  );
}

export function useLoopsList(backend: LoopsBackend, projectId?: string, targets: readonly string[] = [], gatewayUrl?: string) {
  const scope = JSON.stringify([projectId ?? null, projectId ? [...new Set(targets)].sort() : [], projectId ? gatewayUrl ?? null : null]);
  const [state, setState] = useState<ListState | null>(null);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    const [project, linkedTargets, gateway] = JSON.parse(scope) as [string | null, string[], string | null];
    let resolvedGlobal: LoopsList | null = null;
    let globalSucceeded = false;

    const scopedPromise = backend.invoke<LoopsList>(
      "loops_list",
      project ? { project, targets: linkedTargets, ...(gateway ? { gatewayUrl: gateway } : {}) } : {},
    );

    // Optional unscoped machine catalog read runs independently so a slow or
    // failing secondary scan never blocks available project rows.
    if (project) {
      void backend.invoke<LoopsList>("loops_list", {}).then(
        res => {
          if (!isLoopsList(res)) return;
          globalSucceeded = true;
          resolvedGlobal = res;
          if (request !== generation.current) return;
          setState(old => (old?.scope === scope ? { ...old, globalData: res } : old));
        },
        () => {
          // Optional machine catalog read failed; keep the project view clean.
        },
      );
    }

    try {
      const data = await scopedPromise;
      if (!isLoopsList(data)) throw new Error("Invalid loops list");
      if (request === generation.current) {
        setState(old => ({
          scope,
          data,
          globalData: project
            ? (globalSucceeded ? resolvedGlobal : old?.scope === scope ? old.globalData : null)
            : null,
          error: "",
        }));
      }
    } catch {
      if (request === generation.current) {
        setState(old => ({
          scope,
          data: old?.scope === scope ? old.data : null,
          globalData: old?.scope === scope ? old.globalData : null,
          error: "Could not refresh loops from this machine.",
        }));
      }
    }
  }, [backend, scope]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (document.visibilityState !== "hidden") await refresh();
      if (active) timer = setTimeout(poll, 30000);
    }
    void poll();
    return () => { active = false; clearTimeout(timer); generation.current++; };
  }, [refresh]);

  return {
    data: state?.scope === scope ? state.data : null,
    globalData: state?.scope === scope ? state.globalData : null,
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

export function loopSchedule(schedule: string | null) {
  if (schedule === null) return "Always on";
  const names: Record<string, string> = { hourly: "Every hour", daily: "Every day", weekly: "Every week", monthly: "Every month" };
  return names[schedule] ?? schedule;
}


/** A cached roster is display evidence, never a source of new wake-target suggestions. */
export function loopTargetGateway(snapshot: NexusSnapshot): string | undefined {
  return snapshot.status?.connected === true && !snapshot.gatewayOffline &&
    snapshot.sourceEpoch === snapshot.rosterEpoch && !snapshot.errors.members && !snapshot.errors.threads
    ? snapshot.status.gatewayUrl ?? undefined : undefined;
}
