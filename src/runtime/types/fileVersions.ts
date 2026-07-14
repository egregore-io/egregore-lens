export interface FileVersionRef {
  file_id: string;
  branch_id: string;
  revision: number;
  record_id: string;
}

export interface FileVersionItem {
  ref: FileVersionRef;
  ended_at_ns: number;
  kind: string;
  entry_type?: string | null;
  size_bytes?: number | null;
  exists: boolean;
}

export interface FileVersionsResult {
  schema: "lens.file_versions.v1";
  session_id: string;
  agent_id?: string | null;
  scope_id?: string | null;
  path: string;
  available: boolean;
  items: FileVersionItem[];
  has_before: boolean;
  before_cursor?: Record<string, unknown> | null;
  current_checkpoint_id?: string | null;
}

export interface FileVersionReadResult {
  schema: "lens.file_version_read.v1";
  session_id: string;
  agent_id: string;
  scope_id: string;
  path: string;
  ref: FileVersionRef;
  exists: boolean;
  contents: string;
  lines: number;
  tokens: number;
  size_bytes: number;
  binary: boolean;
}

export interface PreparedFileRestoreResult {
  schema: "lens.file_restore_candidate.v1";
  session_id: string;
  path: string;
  candidate_id: string;
  expected_target_checkpoint_id: string;
  will_delete: boolean;
  expires_at_ms: number;
}

export interface AppliedFileRestoreResult {
  schema: "lens.file_restore_applied.v1";
  session_id: string;
  path: string;
  checkpoint_id: string;
  deleted: boolean;
}
