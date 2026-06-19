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

// The provider the composer shows and the agent uses for a session. A session-local
// model override (the slice's `model`, a Zustand cache set when the user swaps models
// mid-chat) WINS; absent one — a brand-new chat, whose slice has `model: null` — it
// falls back to the profile, so new chats REVERT to the profile's model. See useChatPort.
export function resolveActiveModelProvider(
  sessionModel: SessionModel | null | undefined,
  profileProvider: string | null | undefined,
): string | null {
  return sessionModel?.provider ?? profileProvider ?? null;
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
