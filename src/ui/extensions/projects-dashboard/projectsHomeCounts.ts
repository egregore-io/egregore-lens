import { useEffect, useSyncExternalStore } from "react";
import type { ProjectsHomeFleet } from "./ProjectsHomeFleet";

type Counts = Readonly<Record<string, number>>;
type HomeSnapshot = {
  counts: Counts;
  fleets: ReadonlyMap<string, ProjectsHomeFleet>;
  total: number;
  boardCount: number;
  boardKnown: boolean;
};
const panes = new Map<string, HomeSnapshot>();
const empty: HomeSnapshot = { counts: Object.freeze({}), fleets: new Map(), total: 0, boardCount: 0, boardKnown: false };
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The visible dashboard supplies the rail's projection and bound chat actions. */
export function usePublishProjectsHomeCounts(
  paneId: string,
  counts: Counts,
  fleets: HomeSnapshot["fleets"],
  total = Object.values(counts).reduce((sum, count) => sum + count, 0),
  boardCount = total,
  boardKnown = true,
) {
  useEffect(() => {
    const snapshot = { counts, fleets, total, boardCount, boardKnown };
    panes.set(paneId, snapshot);
    notify();
    return () => {
      if (panes.get(paneId) === snapshot) {
        panes.delete(paneId);
        notify();
      }
    };
  }, [paneId, counts, fleets, total, boardCount, boardKnown]);
}

export function useProjectsHomeRail(paneId: string | null) {
  const read = () => (paneId && panes.get(paneId)) || empty;
  return useSyncExternalStore(subscribe, read, read);
}
