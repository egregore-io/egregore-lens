import { invokeBackend } from "./transports/nativeBackend";

export interface StorageEntry {
  key: string;
  kind: string;
  label: string;
  owner: string | null;
  bytes: number | null;
  files: number | null;
  modifiedAt: number | null;
  inUse: boolean | null;
  former: boolean;
  details?: StorageEntry[];
}
export interface StorageSnapshot {
  entries: StorageEntry[];
  measuredAt: number;
  incomplete?: boolean;
  nexusStatus?: "ok" | "unsupported" | "unavailable";
  disk: { localBytes: number; total: number; free: number } | null;
}
export function readStorage(refresh = false) {
  return invokeBackend<StorageSnapshot>("storage.read", { refresh });
}
