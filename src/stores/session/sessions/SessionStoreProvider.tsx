import type { ReactNode } from "react";

import {
  SessionRuntimeProvider,
  useSessionRuntime,
} from "./runtime/SessionRuntimeProvider";
import type { WorkspaceContextValue } from "./runtime/types";

export type SessionStoreValue = WorkspaceContextValue;

export function SessionStoreProvider({ children }: { children: ReactNode }) {
  return <SessionRuntimeProvider>{children}</SessionRuntimeProvider>;
}

export function useSessionStore(): SessionStoreValue {
  return useSessionRuntime();
}
