/**
 * Door for a Workspace rail section's header count. The Workspace rail owns
 * each section heading; the plugin that fills the section knows how many
 * items it has. A section body reports its count with
 * `useWorkspaceSectionCount`, and the heading shows it. Outside a Workspace
 * section (the full plugin panel) the hook does nothing.
 *
 * A section that can be searched offers it with `useWorkspaceSectionSearch`;
 * the heading shows the search button.
 */
import { createContext, useContext, useEffect, useSyncExternalStore } from "react";

export type WorkspaceSectionSearch = { label: string; open(): void };

export type WorkspaceSectionReporter = {
  setCount(count: number | null): void;
  setSearch?(search: WorkspaceSectionSearch | null): void;
};

export const WorkspaceSectionContext =
  createContext<WorkspaceSectionReporter | null>(null);

export function useWorkspaceSectionCount(count: number | null): void {
  const section = useContext(WorkspaceSectionContext);
  useEffect(() => {
    section?.setCount(count);
  }, [section, count]);
  useEffect(() => () => section?.setCount(null), [section]);
}

/** `open` must keep its identity between renders. */
export function useWorkspaceSectionSearch(label: string | null, open: () => void): void {
  const section = useContext(WorkspaceSectionContext);
  useEffect(() => {
    if (!label) return;
    section?.setSearch?.({ label, open });
    return () => section?.setSearch?.(null);
  }, [section, label, open]);
}

let workspaceAgentsCount: number | null = null;
const workspaceAgentsCountListeners = new Set<() => void>();

export function reportWorkspaceAgentsCount(count: number | null): void {
  const normalized =
    typeof count === "number" && Number.isFinite(count) && count >= 0
      ? Math.floor(count)
      : null;
  if (workspaceAgentsCount === normalized) return;
  workspaceAgentsCount = normalized;
  for (const listener of workspaceAgentsCountListeners) listener();
}

export function useWorkspaceAgentsCount(): number | null {
  return useSyncExternalStore(
    (listener) => {
      workspaceAgentsCountListeners.add(listener);
      return () => {
        workspaceAgentsCountListeners.delete(listener);
      };
    },
    () => workspaceAgentsCount,
    () => null,
  );
}

let workspaceJobsCount: number | null = null;
const workspaceJobsCountListeners = new Set<() => void>();

export function reportWorkspaceJobsCount(count: number | null): void {
  const normalized =
    typeof count === "number" && Number.isFinite(count) && count >= 0
      ? Math.floor(count)
      : null;
  if (workspaceJobsCount === normalized) return;
  workspaceJobsCount = normalized;
  for (const listener of workspaceJobsCountListeners) listener();
}

export function useWorkspaceJobsCount(): number | null {
  return useSyncExternalStore(
    (listener) => {
      workspaceJobsCountListeners.add(listener);
      return () => {
        workspaceJobsCountListeners.delete(listener);
      };
    },
    () => workspaceJobsCount,
    () => null,
  );
}
