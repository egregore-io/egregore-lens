export interface ArchiveLastRunInput {
  atMs: number;
  ok: boolean;
  error?: string | null;
  archivedRows?: number | null;
}

export interface ArchiveLastRunDescription {
  text: string;
  value: string | null;
  failed: boolean;
}

export function formatArchiveWhen(atMs: number, nowMs?: number): string;

export function describeLastArchiveRun(
  lastRun: ArchiveLastRunInput | null | undefined,
  lastOkAtMs?: number | null,
  nowMs?: number,
): ArchiveLastRunDescription;
