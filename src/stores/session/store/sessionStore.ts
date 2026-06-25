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
  // The app-wide active profile. The agent has exactly ONE active profile today;
  // the per-slice `profile` is the future per-pane override. A read keys the slice
  // first, then falls back HERE — so a slice that never received the profile write
  // (the freshly-reset `__draft__` slot after New chat; any session whose slice was
  // created before boot's getActive→setActiveProfile resolved) still shows it. Without
  // this fallback the boot resolution races navigation: it writes the profile to
  // whatever slice is current at resolve-time (often a restored session), New chat then
  // points `currentSessionId` at the empty draft slice, and the chip reads null
  // (FE-PROF-STATUS-1 / FE-SESS-BOOT-1).
  activeProfile: ActiveProfileResult | null;
  setCurrent: (id: string | null) => void;
  setSlice: (id: string, slice: SessionSlice) => void;
  patchSlice: (id: string, patch: Partial<SessionSlice>) => void;
  removeSlice: (id: string) => void;
  setActiveProfile: (profile: ActiveProfileResult | null) => void;
}

// The slot a draftless (not-yet-sent) chat lives in: currentSessionId === null.
export const DRAFT_KEY = "__draft__";

export function emptySlice(id: string): SessionSlice {
  return { id, profile: null, model: null, messages: [], status: "idle", meta: null };
}

// Resolve the active profile a session should show: the session's OWN slice profile
// if it has one, else the app-wide active profile. The fallback is what makes a fresh
// New chat (the empty draft slice) show the boot-resolved profile instead of "◆ —"
// regardless of which slice boot's getActive→setActiveProfile happened to write
// (FE-PROF-STATUS-1 / FE-SESS-BOOT-1). Pure — unit-tested without a render.
export function activeProfileForSession(
  state: Pick<SessionStoreState, "sessions" | "activeProfile">,
  sessionId: string | null,
): ActiveProfileResult | null {
  const id = sessionId ?? DRAFT_KEY;
  return state.sessions[id]?.profile ?? state.activeProfile ?? null;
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
  activeProfile: null,
  setCurrent: (id) => set({ currentSessionId: id }),
  setActiveProfile: (profile) => set({ activeProfile: profile }),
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
