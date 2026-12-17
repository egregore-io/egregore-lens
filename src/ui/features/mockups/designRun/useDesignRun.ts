import { useCallback, useEffect, useRef, useState } from "react";
import { humanErrorMessage } from "@/lib/humanErrors";
import { useLensRuntimeOptional } from "@/runtime";
import type { DesignRunRead } from "@/runtime/types/reviews";
import {
  readExperimentalSettings,
  subscribeExperimentalSettings,
} from "@/stores/workbench/appChrome/experimentalSettings";

export type DesignRunLoad =
  | { status: "probing" }
  | { status: "legacy"; path?: string | null }
  | { status: "error"; message: string }
  | { status: "ready"; read: DesignRunRead; newer: DesignRunRead | null; path?: string };

const POLL_MS = 4500;

/**
 * C47 R: the run a path belongs to. A path with no run is legacy and keeps the ordinary
 * review. A newer generation is announced in `newer`, never swapped in under a reviewer.
 */
export function useDesignRun(path: string | null): DesignRunLoad & {
  adopt(): void;
  reload(): void;
  /** Show a read this pane just produced (a branch), without waiting for the next poll. */
  replace(read: DesignRunRead): void;
} {
  const runtimeReview = useLensRuntimeOptional()?.comments?.review;
  // The reversible run reader (plan: rollout and rollback). Off, every path is legacy.
  const [enabled, setEnabled] = useState(() => readExperimentalSettings().designRuns);
  useEffect(() => subscribeExperimentalSettings(() => setEnabled(readExperimentalSettings().designRuns)), []);
  const review = enabled ? runtimeReview : undefined;
  const [load, setLoad] = useState<DesignRunLoad>({ status: "probing" });
  const visit = useRef(0);
  const current = useRef<DesignRunLoad>(load);
  current.current = load;

  const read = useCallback(async (mine: number, first: boolean) => {
    if (!path || !review?.run) {
      if (mine === visit.current) setLoad({ status: "legacy", path });
      return;
    }
    try {
      const next = await review.run(path);
      if (mine !== visit.current) return;
      const now = current.current;
      if (now.status === "ready" && !first) {
        if (next.manifest.generation !== now.read.manifest.generation || next.warning !== now.read.warning) {
          setLoad({ ...now, newer: next });
        }
        return;
      }
      setLoad({ status: "ready", read: next, newer: null, path: path ?? undefined });
    } catch (error) {
      if (mine !== visit.current) return;
      const message = humanErrorMessage(error, "Could not open this mock-up.");
      if (/\[not_a_run\]/.test(message) || /no design run/i.test(message)) {
        if (first) setLoad({ status: "legacy", path });
        return;
      }
      if (first || current.current.status !== "ready") setLoad({ status: "error", message });
    }
  }, [path, review]);

  useEffect(() => {
    const mine = ++visit.current;
    setLoad({ status: "probing" });
    void read(mine, true);
    const timer = window.setInterval(() => {
      if (!document.hidden && current.current.status === "ready") void read(visit.current, false);
    }, POLL_MS);
    return () => {
      visit.current++;
      window.clearInterval(timer);
    };
  }, [read]);

  const adopt = useCallback(() => {
    setLoad((now) => (now.status === "ready" && now.newer ? { status: "ready", read: now.newer, newer: null, path: now.path } : now));
  }, []);
  const reload = useCallback(() => {
    const mine = ++visit.current;
    void read(mine, true);
  }, [read]);
  // A read for another path is never shown for this one (a new link waits for its own run).
  const shown: DesignRunLoad = (load.status === "ready" || load.status === "legacy") && (load.path ?? null) !== path
    ? { status: "probing" } : load;
  const replace = useCallback((read: DesignRunRead) => {
    setLoad((now) => (now.status === "ready" ? { status: "ready", read, newer: null, path: now.path } : now));
  }, []);
  return { ...shown, adopt, reload, replace };
}
