import type {
  FileManagerTreeResult,
  WorkspaceFileReadResult,
} from "@/lib/types";
import type { ContextSnapshot } from "@/lib/types";
import type { ActiveProfileResult } from "@/transport/bridge/profileBridge";
import type {
  LensChannel,
  OverseerEvent,
  RewindSnapshotMeta,
  RuntimeEventMeta,
  SessionMeta,
  TurnCompletePayload,
} from "@/transport/bridge/sessionBridge";
import { useContextExplorerPortImpl } from "@/stores/workbench/explorer/contextExplorerPortImpl";
import { useExplorerPortImpl } from "@/stores/workbench/explorer/explorerPortImpl";

export interface ExplorerPort {
  useCurrentSessionId(): string | null;
  getFileTree(sessionId?: string | null): Promise<FileManagerTreeResult>;
  readFile(
    path: string,
    options?: { cwd?: string | null; maxBytes?: number | null },
  ): Promise<WorkspaceFileReadResult>;
}

export type ContextExplorerSessionList = {
  currentSessionId: string | null;
  sessions: SessionMeta[];
};

export type ContextExplorerUnsubscribe = () => void;

export interface ContextExplorerPort {
  getActiveProfile(): Promise<ActiveProfileResult>;
  getSnapshot(
    selector?: number | string,
    sessionId?: string | null,
  ): Promise<ContextSnapshot>;
  listRewindSnapshots(sessionId?: string | null): Promise<RewindSnapshotMeta[]>;
  listSessions(): Promise<ContextExplorerSessionList>;
  onOverseerEvent(
    handler: (event: OverseerEvent) => void,
  ): Promise<ContextExplorerUnsubscribe>;
  onSnapshot(
    handler: (snapshot: ContextSnapshot, meta?: RuntimeEventMeta) => void,
  ): Promise<ContextExplorerUnsubscribe>;
  onTurnComplete(
    handler: (payload: TurnCompletePayload) => void,
  ): Promise<ContextExplorerUnsubscribe>;
  subscribe<T = unknown>(
    channel: LensChannel | string,
    handler: (payload: T) => void,
  ): Promise<ContextExplorerUnsubscribe>;
}

export function useExplorerPort(): ExplorerPort {
  return useExplorerPortImpl();
}

export function useContextExplorerPort(): ContextExplorerPort {
  return useContextExplorerPortImpl();
}

export type {
  OverseerEvent,
  RewindSnapshotMeta,
  SessionMeta,
};
