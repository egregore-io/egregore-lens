import { createContext, useContext } from "react";
import type { WorkspaceContextValue } from "./types";

// The session-runtime context object and its accessor hook live in their OWN module so
// SessionRuntimeProvider.tsx can export ONLY the provider component. React Fast Refresh
// cannot hot-update a module that mixes a component export with a non-component export
// (this hook) — when it can't, Vite hard-reloads the whole import chain and the app
// briefly throws "useSessionRuntime must be used inside SessionRuntimeProvider". Splitting
// them keeps the provider Fast-Refresh-clean.
export const SessionRuntimeContext =
  createContext<WorkspaceContextValue | null>(null);

export function useSessionRuntime(): WorkspaceContextValue {
  const ctx = useContext(SessionRuntimeContext);
  if (!ctx) {
    throw new Error("useSessionRuntime must be used inside SessionRuntimeProvider");
  }
  return ctx;
}

/** Null outside SessionRuntimeProvider — contract-rendered chat leaves use
 * this to degrade gracefully when the chat is not session-backed. */
export function useSessionRuntimeOptional(): WorkspaceContextValue | null {
  return useContext(SessionRuntimeContext);
}
