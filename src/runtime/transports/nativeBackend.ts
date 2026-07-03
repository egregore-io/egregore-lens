import { pyInvoke } from "tauri-plugin-pytauri-api";

export const PROFILE_COMMAND_TIMEOUT_MS = 20000;

export function hasElectronBridge(): boolean {
  return typeof window !== "undefined" && Boolean(window.lensElectron);
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function hasBackendBridge(): boolean {
  return hasElectronBridge() || isTauriRuntime();
}

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export async function invokeBackend<T>(
  command: string,
  args: Record<string, unknown>,
): Promise<T> {
  if (hasElectronBridge()) {
    return window.lensElectron!.invoke<T>(command, args);
  }
  if (!hasBackendBridge()) {
    throw new Error(`Lens backend bridge is not available for ${command}.`);
  }
  return pyInvoke<T>(command, args);
}

export type BackendFallbackPolicy = "always" | "onlyWithoutBackend";

export interface InvokeBackendWithDevFallbackOptions<T> {
  command: string;
  args?: Record<string, unknown>;
  timeoutMs?: number;
  label?: string;
  fallback?: (error: unknown) => Promise<T>;
  fallbackPolicy?: BackendFallbackPolicy;
}

export async function invokeBackendWithDevFallback<T>(
  options: InvokeBackendWithDevFallbackOptions<T>,
): Promise<T> {
  const {
    command,
    args = {},
    timeoutMs,
    label = command,
    fallback,
    fallbackPolicy = "onlyWithoutBackend",
  } = options;
  try {
    const invoke = invokeBackend<T>(command, args);
    return timeoutMs == null ? await invoke : await withTimeout(invoke, timeoutMs, label);
  } catch (error) {
    if (!fallback) throw error;
    if (fallbackPolicy === "onlyWithoutBackend" && hasBackendBridge()) {
      throw error;
    }
    return fallback(error);
  }
}
