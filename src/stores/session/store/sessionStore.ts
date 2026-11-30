import { create } from "zustand";
import type { ActiveProfileResult } from "@/runtime/types/profiles";
import type { SessionMeta } from "@/runtime/types/sessions";
import type { ChatMessage } from "@/lib/types";

// Session-store refactor (see internal/plans/session-store/PLAN.md). The global
// singleton in SessionRuntimeProvider (one sessionId, one activeProfile) moves onto a
// map keyed by sessionId. The chip, the agent, and writers all touch ONE slice → model
// sync is bidirectional by construction, and per-pane sessions become representable.
//
// Phase 1: the store exists and is mirrored one-way FROM the provider; consumers and the
// manager's backend sync land in later phases.

export type SessionStatus = "idle" | "running" | "error";

export interface SessionModel {
  provider: string | null;
  reasoningEffort: string;
}

export interface SessionSlice {
  id: string;
  profile: ActiveProfileResult | null;
  messages: ChatMessage[];
  status: SessionStatus;
  meta: SessionMeta | null;
}

export const MAX_CACHED_SESSION_SLICES = 6;

export interface SessionStoreState {
  sessions: Record<string, SessionSlice>;
  currentSessionId: string | null;
  setCurrent: (id: string | null) => void;
  setSlice: (id: string, slice: SessionSlice) => void;
  patchSlice: (id: string, patch: Partial<SessionSlice>) => void;
  removeSlice: (id: string) => void;
}

export function emptySlice(id: string): SessionSlice {
  return { id, profile: null, messages: [], status: "idle", meta: null };
}

const sessionLruOrder: string[] = [];

function touchSessionLru(id: string | null): void {
  if (!id) return;
  const idx = sessionLruOrder.indexOf(id);
  if (idx !== -1) sessionLruOrder.splice(idx, 1);
  sessionLruOrder.push(id);
}

function pruneSessionSlices(
  sessions: Record<string, SessionSlice>,
  currentSessionId: string | null,
  protectedId?: string | null,
): Record<string, SessionSlice> {
  // Reconcile LRU list with current keys (handles direct setState resets in tests).
  for (let i = sessionLruOrder.length - 1; i >= 0; i -= 1) {
    if (!(sessionLruOrder[i]! in sessions)) {
      sessionLruOrder.splice(i, 1);
    }
  }
  for (const key of Object.keys(sessions)) {
    if (!sessionLruOrder.includes(key)) {
      sessionLruOrder.push(key);
    }
  }
  const keys = Object.keys(sessions);
  if (keys.length <= MAX_CACHED_SESSION_SLICES) return sessions;

  const next = { ...sessions };
  let count = keys.length;
  for (let i = 0; i < sessionLruOrder.length && count > MAX_CACHED_SESSION_SLICES; ) {
    const candidateId = sessionLruOrder[i]!;
    const slice = next[candidateId];
    if (
      candidateId === currentSessionId ||
      candidateId === protectedId ||
      slice?.status === "running"
    ) {
      i += 1;
      continue;
    }
    delete next[candidateId];
    sessionLruOrder.splice(i, 1);
    count -= 1;
  }
  return count === keys.length ? sessions : next;
}

export const useSessionStore = create<SessionStoreState>((set) => ({
  sessions: {},
  currentSessionId: null,
  setCurrent: (id) =>
    set((state) => {
      touchSessionLru(id);
      const sessions = pruneSessionSlices(state.sessions, id, id);
      return { currentSessionId: id, sessions };
    }),
  setSlice: (id, slice) =>
    set((state) => {
      touchSessionLru(id);
      const sessions = pruneSessionSlices(
        { ...state.sessions, [id]: slice },
        state.currentSessionId,
        id,
      );
      return { sessions };
    }),
  patchSlice: (id, patch) =>
    set((state) => {
      touchSessionLru(id);
      const sessions = pruneSessionSlices(
        {
          ...state.sessions,
          [id]: { ...(state.sessions[id] ?? emptySlice(id)), ...patch },
        },
        state.currentSessionId,
        id,
      );
      return { sessions };
    }),
  removeSlice: (id) =>
    set((state) => {
      const idx = sessionLruOrder.indexOf(id);
      if (idx !== -1) sessionLruOrder.splice(idx, 1);
      if (!(id in state.sessions)) return state;
      const sessions = { ...state.sessions };
      delete sessions[id];
      return { sessions };
    }),
}));
