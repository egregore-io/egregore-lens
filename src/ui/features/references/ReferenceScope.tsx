import { createContext, useContext, type ReactNode } from "react";
import { ProjectFleetLanes } from "./ProjectFleetLanes";
import { useProjectReferenceScope } from "./useProjectReferenceScope";
import type { ReferenceScope as ReferenceScopeValue } from "./references";

/** A modal relinquishes the workbench after an agent link successfully opens its lane. */
export const AgentLaneOpened = createContext<(() => void) | undefined>(undefined);

const ScopeContext = createContext<ReferenceScopeValue | null>(null);

/**
 * The surface a reference appears in (its exact Gateway and project). A
 * plugin's kind resolves only inside one, against that scope; outside any, or
 * where its owner does not know the token, it is plain text.
 */
export function ReferenceScope({ value, children }: { value: ReferenceScopeValue | null; children: ReactNode }) {
  return <ScopeContext.Provider value={value}>{children}</ScopeContext.Provider>;
}

/**
 * A project's surface (a task's description): its references resolve
 * against that project and its authorized runtime links (its Nexus agents
 * and channels), read once while it is shown.
 */
export function ProjectReferenceScope({ projectId, children }: { projectId: string | null; children: ReactNode }) {
  const value = useProjectReferenceScope(projectId);
  return <ScopeContext.Provider value={value}><ProjectFleetLanes projectId={projectId}>{children}</ProjectFleetLanes></ScopeContext.Provider>;
}

export function useReferenceScope(): ReferenceScopeValue | null {
  return useContext(ScopeContext);
}
