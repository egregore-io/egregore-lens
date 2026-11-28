import { useLayoutEffect } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";

export type RefreshCleanPreview = (
  baseline: WorkspaceFileReadResult,
  stillReading: () => boolean,
) => Promise<void>;

const INTERVAL_MS = 1_250;

/** Refresh only the displayed disk preview; Edit owns a separate baseline. */
export function useCleanFilePreviewRefresh(
  file: WorkspaceFileReadResult | null,
  refresh: RefreshCleanPreview | undefined,
  enabled: boolean,
) {
  useLayoutEffect(() => {
    if (!enabled || !refresh || !file || file.binary) return;
    let retired = false;
    let inFlight = false;
    const stillReading = () => !retired && !document.hidden;
    const check = async () => {
      if (inFlight || !stillReading()) return;
      inFlight = true;
      try {
        await refresh(file, stillReading);
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => { void check(); }, INTERVAL_MS);
    return () => {
      retired = true;
      window.clearInterval(timer);
    };
  }, [enabled, file, refresh]);
}
