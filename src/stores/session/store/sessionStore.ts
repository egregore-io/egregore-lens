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
  model: SessionModel | null;
  messages: ChatMessage[];
  status: SessionStatus;
  meta: SessionMeta | null;
}

export interface SessionStoreState {
  sessions: Record<string, SessionSlice>;
  currentSessionId: string | null;
  setCurrent: (id: string | null) => void;
  setSlice: (id: string, slice: SessionSlice) => void;
  patchSlice: (id: string, patch: Partial<SessionSlice>) => void;
  removeSlice: (id: string) => void;
}

export function emptySlice(id: string): SessionSlice {
  return { id, profile: null, model: null, messages: [], status: "idle", meta: null };
}

// The provider the composer shows and the agent uses. The current PROFILE's provider
// is the source of truth — `profileProvider` is always present (a profile is always
// active), so this NEVER returns null. A session-local override (the slice's `model`,
// set ONLY by a deliberate mid-session model change) WINS and stays on that chat; a
// fresh chat has no override, so it shows the profile's model. See useChatPort.
export function resolveActiveModelProvider(
  sessionModel: SessionModel | null | undefined,
  profileProvider: string,
): string {
  return sessionModel?.provider ?? profileProvider;
}

export const useSessionStore = create<SessionStoreState>((set) => ({
  sessions: {},
  currentSessionId: null,
  setCurrent: (id) => set({ currentSessionId: id }),
  setSlice: (id, slice) =>
    set((state) => ({ sessions: { ...state.sessions, [id]: slice } })),
  patchSlice: (id, patch) =>
    set((state) => ({
      sessions: {
        ...state.sessions,
        [id]: { ...(state.sessions[id] ?? emptySlice(id)), ...patch },
      },
    })),
  removeSlice: (id) =>
    set((state) => {
      if (!(id in state.sessions)) return state;
      const sessions = { ...state.sessions };
      delete sessions[id];
      return { sessions };
    }),
}));
