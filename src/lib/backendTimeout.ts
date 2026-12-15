export const BACKEND_TIMEOUT_CODE = "BACKEND_TIMEOUT" as const;

export class BackendTimeoutError extends Error {
  readonly code = BACKEND_TIMEOUT_CODE;
  readonly label: string;
  readonly timeoutMs: number;

  constructor(label: string, timeoutMs: number, message?: string) {
    super(message ?? "The request timed out. Please try again.");
    this.name = "BackendTimeoutError";
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Recognizes ONLY transport-owned bridge timeout errors (`BackendTimeoutError`
 * or objects stamped with `code: "BACKEND_TIMEOUT"`), never arbitrary backend
 * error messages that happen to contain timeout wording.
 */
export function isBackendTimeoutError(error: unknown): boolean {
  if (error instanceof BackendTimeoutError) return true;
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === BACKEND_TIMEOUT_CODE
  );
}
