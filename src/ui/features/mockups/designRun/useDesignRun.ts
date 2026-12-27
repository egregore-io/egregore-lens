import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { humanErrorMessage } from "@/lib/humanErrors";
import { joinRead, type Answer, type SharedRead } from "@/lib/sharedReads";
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
 * Nothing tells of a changed run, so it is asked for again and again while it is `onScreen`.
 */
export function useDesignRun(path: string | null, onScreen = true): DesignRunLoad & {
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
  const reader = review?.run ? review : null;
  const current = useRef<DesignRunLoad>(load);
  current.current = load;
  const shared = useRef<SharedRead<DesignRunRead> | null>(null);
  // Asked for as if it was never read: its next answer is shown, whatever is on the screen.
  const [asked, setAsked] = useState(0);
  const first = useRef(true);

  const got = useCallback((answer: Answer<DesignRunRead>) => {
    const now = current.current;
    const isFirst = first.current;
    first.current = false;
    if ("value" in answer) {
      const next = answer.value;
      if (now.status !== "ready" || isFirst) setLoad({ status: "ready", read: next, newer: null, path: path ?? undefined });
      else if (next.manifest.generation !== now.read.manifest.generation || next.warning !== now.read.warning) {
        setLoad({ ...now, newer: next });
      }
      return;
    }
    const message = humanErrorMessage(answer.error, "Could not open this mock-up.");
    if (/\[not_a_run\]/.test(message) || /no design run/i.test(message)) {
      if (isFirst) setLoad({ status: "legacy", path });
    } else if (isFirst || now.status !== "ready") setLoad({ status: "error", message });
  }, [path]);

  useEffect(() => {
    first.current = true;
    setLoad(path && reader ? { status: "probing" } : { status: "legacy", path });
  }, [path, reader]);
  // A path without a run, or one that could not be read, is not asked for again by itself.
  const settled = (load.status === "legacy" || load.status === "error") && !first.current;
  useEffect(() => {
    if (!path || !reader || !onScreen || settled) return;
    const joined = joinRead(reader, `run:${path}`, { read: () => reader.run(path) }, { everyMs: POLL_MS, got });
    shared.current = joined;
    return () => {
      joined.leave();
      shared.current = null;
    };
  }, [path, reader, onScreen, settled, got, asked]);

  const adopt = useCallback(() => {
    setLoad((now) => (now.status === "ready" && now.newer ? { status: "ready", read: now.newer, newer: null, path: now.path } : now));
  }, []);
  const reload = useCallback(() => {
    first.current = true;
    if (shared.current) void shared.current.fresh();
    else setAsked((now) => now + 1);
  }, []);
  // A read for another path is never shown for this one (a new link waits for its own run).
  const elsewhere = (load.status === "ready" || load.status === "legacy") && (load.path ?? null) !== path;
  const replace = useCallback((read: DesignRunRead) => {
    shared.current?.put(read);
    setLoad((now) => (now.status === "ready" ? { status: "ready", read, newer: null, path: now.path } : now));
  }, []);
  // One object per state: the pane's header is built from it.
  return useMemo(() => {
    const shown: DesignRunLoad = elsewhere ? { status: "probing" } : load;
    return { ...shown, adopt, reload, replace };
  }, [elsewhere, load, adopt, reload, replace]);
}
