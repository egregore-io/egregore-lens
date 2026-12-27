type StoredVersion = { path: string; bytes: Uint8Array; sha256: string };

export function readSharedMockupVersion(
  file: string,
  review: unknown,
  content: (ref: { fileId: string; projectId: string | null }, version: number) => Promise<StoredVersion>,
): Promise<string>;

export function createMockupHost(options?: { scripts?: boolean }): {
  open(input: { root: string; file: string; html?: string; owner?: number }): { token: string; url: string };
  handle(request: { method: string; url: string }): Promise<{ status: number; body: string | Uint8Array | null; headers: Record<string, string> }>;
};
