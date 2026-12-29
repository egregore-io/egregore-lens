import { humanErrorMessage } from "@/lib/humanErrors";
import { logInteraction } from "@/lib/interactionLog";
import { MobileDisconnect } from "@/lib/mobileDisconnect";
import { toast as showToast } from "@/stores/toasts";
import {
  createUserActionId,
  emitUserAction,
  type UserActionTarget,
} from "./userActionContract";

export type UserActionErrorOptions = {
  area: string;
  action: string;
  message: string | ((error: unknown) => string);
  details?: Record<string, unknown>;
  technicalDetail?: string | null;
  actionLabel?: string;
  onAction?: () => void;
  actionId?: string;
  sessionId?: string | null;
  surfaceId?: string | null;
  target?: UserActionTarget;
  setError?: (message: string) => void;
  toastDedupeKey?: string;
  onToastId?: (id: string) => void;
  toast?: boolean;
  rethrow?: boolean;
};

export function surfaceUserActionError(
  error: unknown,
  options: UserActionErrorOptions,
): string {
  const rawError = error instanceof Error ? error.message : typeof error === "string" ? error : String(error ?? "");
  const hasFoldablePayload = /PAYLOAD:\s*[\[{]|\[lens:[a-z0-9_.:-]+\]|Traceback \(most recent call last\):/i.test(rawError);
  const technicalDetail =
    options.technicalDetail !== undefined
      ? options.technicalDetail
      : hasFoldablePayload
        ? rawError
        : undefined;
  const message = options.technicalDetail !== undefined
    ? (typeof options.message === "function" ? options.message(error) : options.message)
    : formatUserActionMessage(error, options.message);
  logInteraction(options.area, `${options.action}:error`, {
    ...options.details,
    error: String(error),
  });
  options.setError?.(message);
  if (options.toast !== false && !(error instanceof MobileDisconnect)) {
    const id = showToast({
      kind: "error",
      message,
      ...(technicalDetail ? { details: technicalDetail } : {}),
      ...(options.toastDedupeKey ? { dedupeKey: options.toastDedupeKey } : {}),
      ...(options.actionLabel ? { actionLabel: options.actionLabel, onAction: options.onAction } : {}),
      ...(technicalDetail || options.actionLabel ? { durationMs: 8000 } : {}),
    });
    options.onToastId?.(id);
  }
  return message;
}

export async function runUserAction<T>(
  action: () => Promise<T> | T,
  options: UserActionErrorOptions,
): Promise<T | undefined> {
  try {
    const result = await action();
    return result;
  } catch (error) {
    surfaceUserActionError(error, options);
    if (options.rethrow) throw error;
    return undefined;
  }
}

export async function runTrackedUserAction<T>(
  action: () => Promise<T> | T,
  options: UserActionErrorOptions & { actionId?: string },
): Promise<T | undefined> {
  const actionId = options.actionId ?? createUserActionId();
  const fact = (
    phase: "started" | "succeeded" | "failed",
    details = options.details,
  ) =>
    emitUserAction({
      actionId,
      area: options.area,
      action: options.action,
      phase,
      sessionId: options.sessionId,
      surfaceId: options.surfaceId,
      target: options.target,
      details,
    });
  fact("started");
  try {
    const result = await action();
    fact("succeeded");
    return result;
  } catch (error) {
    fact("failed", {
      ...options.details,
      error_code: error instanceof Error ? error.name : "ActionError",
    });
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
  return humanErrorMessage(error, "");
}
