import type { ReactNode } from "react";

import {
  useWorkspace,
  WorkspaceProvider,
} from "@/workspace/WorkspaceProvider";
import type { WorkspaceContextValue } from "@/workspace/workspaceTypes";

export type SessionStoreValue = WorkspaceContextValue;

export function SessionStoreProvider({ children }: { children: ReactNode }) {
  return <WorkspaceProvider>{children}</WorkspaceProvider>;
}

export function useSessionStore(): SessionStoreValue {
  return useWorkspace();
}
