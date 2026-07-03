import { logInteraction } from "@/lib/interactionLog";
import { toast as showToast } from "@/stores/toasts";

export type UserActionErrorOptions = {
  area: string;
  action: string;
  message: string | ((error: unknown) => string);
  details?: Record<string, unknown>;
  setError?: (message: string) => void;
  toast?: boolean;
  rethrow?: boolean;
};

export function surfaceUserActionError(
  error: unknown,
  options: UserActionErrorOptions,
): string {
  const message = formatUserActionMessage(error, options.message);
  logInteraction(options.area, `${options.action}:error`, {
    ...options.details,
    error: String(error),
  });
  options.setError?.(message);
  if (options.toast !== false) {
    showToast({ kind: "error", message });
  }
  return message;
}

export async function runUserAction<T>(
  action: () => Promise<T> | T,
  options: UserActionErrorOptions,
): Promise<T | undefined> {
  try {
    return await action();
  } catch (error) {
    surfaceUserActionError(error, options);
    if (options.rethrow) throw error;
    return undefined;
  }
}

export function fireUserAction<T>(
  action: () => Promise<T> | T,
  options: UserActionErrorOptions,
): void {
  void runUserAction(action, options);
}

function formatUserActionMessage(
  error: unknown,
  message: string | ((error: unknown) => string),
): string {
  if (typeof message === "function") return message(error);
  const reason = errorMessage(error);
  if (!reason) return message;
  return `${message} ${reason}`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (error == null) return "";
  return String(error);
}
