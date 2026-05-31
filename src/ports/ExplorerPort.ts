import type {
  FileManagerTreeResult,
  WorkspaceFileReadResult,
} from "@/lib/types";
import { useExplorerPortImpl } from "@/stores/explorer/explorerPortImpl";

export interface ExplorerPort {
  useCurrentSessionId(): string | null;
  getFileTree(sessionId?: string | null): Promise<FileManagerTreeResult>;
  readFile(
    path: string,
    options?: { cwd?: string | null; maxBytes?: number | null },
  ): Promise<WorkspaceFileReadResult>;
}

export function useExplorerPort(): ExplorerPort {
  return useExplorerPortImpl();
}
