/**
 * Door for a Workspace rail section's header count. The Workspace rail owns
 * each section heading; the plugin that fills the section knows how many
 * items it has. A section body reports its count with
 * `useWorkspaceSectionCount`, and the heading shows it. Outside a Workspace
 * section (the full plugin panel) the hook does nothing.
 */
import { createContext, useContext, useEffect } from "react";

export type WorkspaceSectionReporter = {
  setCount(count: number | null): void;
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
