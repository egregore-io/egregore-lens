import type { ReactNode } from "react";

import {
  SessionRuntimeProvider,
  useSessionRuntime,
} from "./SessionRuntimeProvider";
import type { WorkspaceContextValue } from "@/workspace/workspaceTypes";

export type SessionStoreValue = WorkspaceContextValue;

export function SessionStoreProvider({ children }: { children: ReactNode }) {
  return <SessionRuntimeProvider>{children}</SessionRuntimeProvider>;
}

export function useSessionStore(): SessionStoreValue {
  return useSessionRuntime();
}
