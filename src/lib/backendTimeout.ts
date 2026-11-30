export class BackendTimeoutError extends Error {
  readonly code = "BACKEND_TIMEOUT" as const;
  readonly label: string;
  readonly timeoutMs: number;

  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = "BackendTimeoutError";
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

export function isBackendTimeoutError(error: unknown): boolean {
  if (error instanceof BackendTimeoutError) return true;
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "BACKEND_TIMEOUT"
  ) {
    return true;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return /\btimed out after \d+ms\b/i.test(message);
}
