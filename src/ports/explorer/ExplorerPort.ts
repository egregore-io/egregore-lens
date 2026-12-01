import type {
  WorkspaceFileReadResult,
} from "@/lib/types";
import type { ContextSnapshot } from "@/lib/types";
import type {
  WorkspaceStagedBinaryFileEditBeginResult,
  WorkspaceBinaryFileEditDiscardResult,
  WorkspaceFileEditBeginResult,
  WorkspaceFileEditSaveResult,
  WorkspaceTreeResult,
} from "@/runtime/types/workspace";
import type { ActiveProfileResult } from "@/runtime/types/profiles";
import type {
  LensChannel,
  OverseerEvent,
  RuntimeEventMeta,
} from "@/runtime/types/events";
import type {
  RewindSnapshotMeta,
  SessionMeta,
} from "@/runtime/types/sessions";
import type { TurnCompletePayload } from "@/runtime/types/chat";
import type {
  AppliedFileRestoreResult,
  FileVersionReadResult,
  FileVersionRef,
  FileVersionsResult,
  PreparedFileRestoreResult,
} from "@/runtime/types/fileVersions";
import { useContextExplorerPortImpl } from "@/stores/workbench/explorer/contextExplorerPortImpl";
import { useExplorerPortImpl } from "@/stores/workbench/explorer/explorerPortImpl";

export interface ExplorerPort {
  useCurrentSessionId(): string | null;
  getUserHomePath(): Promise<string | null>;
  readFile(
    path: string,
    options?: { cwd?: string | null; maxBytes?: number | null; visitId?: string | null; expectedPath?: string },
  ): Promise<WorkspaceFileReadResult>;
  // The browsable tree is a filesystem VIEW (decoupled from the model's open
  // set), not scaffold state — file_manager has no `tree` field.
  readWorkspaceTree(
    path: string,
    options?: {
      cwd?: string | null;
      maxDepth?: number | null;
      maxItems?: number | null;
    },
  ): Promise<WorkspaceTreeResult>;
  /**
   * Session-independent: opens the exact bytes of the path the user selected in
   * Files in this visit and mints its edit grant (the host admits it first).
   */
  beginWorkspaceFileEdit(
    path: string,
    visitId: string | null,
  ): Promise<WorkspaceFileEditBeginResult>;
  /** Session-independent: the one workspace writer. Not a PACT edit or version. */
  saveWorkspaceFileEdit(input: {
    grantId: string;
    path: string;
    content: string;
    actionId: string;
    visitId: string | null;
  }): Promise<WorkspaceFileEditSaveResult>;
  /**
   * Session-independent binary edit door (<= 50 MiB): copies the selected
   * regular file into a private host-owned staging copy and mints a grant.
   */
  beginBinaryWorkspaceFileEdit(
    path: string,
    visitId: string | null,
  ): Promise<WorkspaceStagedBinaryFileEditBeginResult>;
  /** Confirmed atomic save of a verified private binary staging copy. */
  saveBinaryWorkspaceFileEdit(input: {
    grantId: string;
    path: string;
    stagedPath: string;
    actionId: string;
    visitId: string | null;
  }): Promise<WorkspaceFileEditSaveResult>;
  /** Delete the private staging copy and revoke a binary edit grant. */
  discardBinaryWorkspaceFileEdit(
    grantId: string,
    visitId?: string | null,
  ): Promise<WorkspaceBinaryFileEditDiscardResult>;
  /**
   * Whether this session has a live file_manager right now, answered by the
   * backend (never a cached state map). Rejects when the answer is unavailable.
   */
  probeNativeFileManager(sessionId: string): Promise<"bound" | "absent">;
  listFileVersions(
    sessionId: string,
    path: string,
    options?: { cursor?: Record<string, unknown> | null; limit?: number },
  ): Promise<FileVersionsResult>;
  readFileVersion(
    sessionId: string,
    path: string,
    ref: FileVersionRef,
    maxBytes?: number | null,
  ): Promise<FileVersionReadResult>;
  prepareFileRestore(
    sessionId: string,
    path: string,
    ref: FileVersionRef,
  ): Promise<PreparedFileRestoreResult>;
  applyFileRestore(
    sessionId: string,
    candidateId: string,
  ): Promise<AppliedFileRestoreResult>;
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
