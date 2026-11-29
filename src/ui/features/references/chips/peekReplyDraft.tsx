import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { CommentPanelStateProvider } from "@/ui/features/comments/commentPanelState";

type DraftState = { chosen: string; drafts: Record<string, string>; busy: boolean };

/** Belongs to one chip, one runtime and one resolved discussion subject. */
export class PeekReplyDraft {
  private value: DraftState = { chosen: "", drafts: {}, busy: false };
  private listeners = new Set<() => void>();
  snapshot = () => this.value;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  update(change: Partial<DraftState>) {
    this.value = { ...this.value, ...change };
    for (const listener of this.listeners) listener();
  }
}

export type PeekReplyOwner = {
  port: ReturnType<typeof useRuntimeCommentsPort>;
  editors: Map<string, PeekReplyDraft>;
};
const OwnerContext = createContext<PeekReplyOwner | null>(null);
export const usePeekReplyOwner = () => useContext(OwnerContext);

export function useNewPeekReplyOwner(): PeekReplyOwner {
  const port = useRuntimeCommentsPort();
  return useMemo(() => ({ port, editors: new Map<string, PeekReplyDraft>() }), [port]);
}

export function PeekReplyProvider({ children }: { children: ReactNode }) {
  const owner = useNewPeekReplyOwner();
  return (
    <CommentPanelStateProvider>
      <OwnerContext.Provider value={owner}>{children}</OwnerContext.Provider>
    </CommentPanelStateProvider>
  );
}
