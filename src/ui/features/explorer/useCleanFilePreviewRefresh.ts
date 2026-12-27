import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useFileLooks } from "@/lib/fileChanges";
import type { WorkspaceFileReadResult } from "@/lib/types";

export type RefreshCleanPreview = (
  baseline: WorkspaceFileReadResult,
  stillReading: () => boolean,
) => Promise<void>;

/** Refresh only the displayed disk preview; Edit owns a separate baseline. `enabled` only while it can be seen. */
export function useCleanFilePreviewRefresh(
  file: WorkspaceFileReadResult | null,
  refresh: RefreshCleanPreview | undefined,
  enabled: boolean,
) {
  const path = refresh && file && !file.binary ? file.path : null;
  const shown = useRef({ file, refresh });
  // Another file, or an edit, ends every look at the one before.
  const visit = useRef<object | null>(null);
  const busy = useRef<object | null>(null);
  const missed = useRef(false);
  const [turn, setTurn] = useState(0);
  useLayoutEffect(() => { shown.current = { file, refresh }; });
  useLayoutEffect(() => {
    if (!path || !enabled) return;
    const mine = visit.current = {};
    missed.current = false;
    return () => { if (visit.current === mine) visit.current = null; };
  }, [path, enabled]);
  const look = useCallback(() => {
    const mine = visit.current;
    const { file: baseline, refresh: read } = shown.current;
    if (!mine || !baseline || !read) return;
    if (busy.current === mine) {
      missed.current = true;
      return;
    }
    busy.current = mine;
    void read(baseline, () => visit.current === mine && !document.hidden).catch(() => undefined).finally(() => {
      if (busy.current === mine) busy.current = null;
      // One more look, once the text that was just read is the one on the screen.
      if (visit.current === mine && missed.current) setTurn((now) => now + 1);
      missed.current = false;
    });
  }, []);
  useEffect(() => { if (turn) look(); }, [turn, look]);
  useFileLooks(path, enabled, look);
}
