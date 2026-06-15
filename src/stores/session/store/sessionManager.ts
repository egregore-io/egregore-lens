import {
  useSessionStore,
  emptySlice,
  type SessionSlice,
  type SessionModel,
} from "./sessionStore";

// The session manager is the ONLY mutator of the session store. For now it's a thin
// facade over the store setters; the backend sync (apply_profile on setModel,
// applyTurnEvent folding AG-UI events into a slice, load/newChat) lands as consumers
// migrate off SessionRuntimeProvider in later phases of the session-store plan.
export const sessionManager = {
  open(id: string): void {
    const { sessions, setSlice } = useSessionStore.getState();
    if (!sessions[id]) setSlice(id, emptySlice(id));
  },

  close(id: string): void {
    useSessionStore.getState().removeSlice(id);
  },

  switch(id: string | null): void {
    if (id) sessionManager.open(id);
    useSessionStore.getState().setCurrent(id);
  },

  setModel(id: string, model: SessionModel): void {
    useSessionStore.getState().patchSlice(id, { model });
  },

  patch(id: string, patch: Partial<SessionSlice>): void {
    useSessionStore.getState().patchSlice(id, patch);
  },
};
