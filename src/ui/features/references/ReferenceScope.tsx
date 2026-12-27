import { createContext, useContext, type ReactNode } from "react";
import { ProjectFleetLanes } from "./ProjectFleetLanes";
import { useProjectReferenceScope } from "./useProjectReferenceScope";
import type { ReferenceScope as ReferenceScopeValue } from "./references";

/** A modal relinquishes the workbench after an agent link successfully opens its lane. */
export const AgentLaneOpened = createContext<(() => void) | undefined>(undefined);

/** A detached host may provide structural layout state without drawing a rail. */
export const ReferenceRailAvailable = createContext(true);

/** Chat hosts choose their visible ticket presentation. */
export const ChatTicketReferenceTarget = createContext<"rail" | "popup">("rail");

/** Positive host signal: true only inside an Action Board surface (board, list, or detail).
 *  Ordinary chats may still prefer the rail for ticket links without being on the board. */
export const InActionBoardHost = createContext(false);

export const TicketReferenceTarget = createContext<"rail" | "popup">("popup");

/** Draws a name that no owner knows in this scope, for a surface that knows it by itself. Null: plain text. */
export const KnownNamesContext = createContext<((written: string) => ReactNode) | null>(null);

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
export function ProjectReferenceScope({
  projectId,
  children,
  ticketTarget,
  inActionBoard,
}: {
  projectId: string | null;
  children: ReactNode;
  ticketTarget?: "rail" | "popup";
  inActionBoard?: boolean;
}) {
  const value = useProjectReferenceScope(projectId);
  const inheritedTarget = useContext(TicketReferenceTarget);
  const inheritedBoard = useContext(InActionBoardHost);
  return (
    <InActionBoardHost.Provider value={inActionBoard ?? inheritedBoard}>
      <TicketReferenceTarget.Provider value={ticketTarget ?? inheritedTarget}>
        <ScopeContext.Provider value={value}><ProjectFleetLanes projectId={projectId}>{children}</ProjectFleetLanes></ScopeContext.Provider>
      </TicketReferenceTarget.Provider>
    </InActionBoardHost.Provider>
  );
}

export function useReferenceScope(): ReferenceScopeValue | null {
  return useContext(ScopeContext);
}
