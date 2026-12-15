import { pyInvoke } from "tauri-plugin-pytauri-api";
import {
  BACKEND_TIMEOUT_CODE,
  BackendTimeoutError,
  isBackendTimeoutError,
} from "@/lib/backendTimeout";
import { BackendNotAdmittedError, NOT_ADMITTED_CODE } from "@/lib/backendNotAdmitted";

export { BackendTimeoutError, isBackendTimeoutError };

export const PROFILE_COMMAND_TIMEOUT_MS = 20000;

/** Wire-naming contract (C4, docs/contracts/wire-naming.md): every wire
 * command id is `<domain>.<name>` — the template type makes a bare literal
 * uncompilable at every direct call site, and the transport rejects a bare
 * id at runtime so a bare name can never be SENT. */
export type WireCommandId = `${string}.${string}`;

export function assertWireCommandId(command: string): WireCommandId {
  if (!command.includes(".")) {
    throw new Error(
      `wire-naming contract: "${command}" is not a namespaced wire command ` +
        `id (<domain>.<name>) — see docs/contracts/wire-naming.md`,
    );
  }
  return command as WireCommandId;
}

export function hasElectronBridge(): boolean {
  return typeof window !== "undefined" && Boolean(window.lensElectron);
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function hasBackendBridge(): boolean {
  return hasElectronBridge() || isTauriRuntime();
}

/**
 * Dev-only Vite middleware endpoints (`/__lens/*`) exist solely under the Vite
 * dev server and never in installed/packaged builds (`import.meta.env.DEV` is
 * statically folded to `false`, or the app is loaded over `file:`).
 */
export function isDevFallbackRuntime(
  env: { DEV?: boolean } = import.meta.env,
): boolean {
  if (!env.DEV) return false;
  if (typeof window !== "undefined" && window.location?.protocol === "file:") {
    return false;
  }
  return true;
}

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new BackendTimeoutError(label, ms));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export async function invokeBackend<T>(
  command: WireCommandId,
  args: Record<string, unknown>,
): Promise<T> {
  assertWireCommandId(command);
  if (hasElectronBridge()) {
    const bridge = window.lensElectron!;
    if (typeof bridge.invokeEnvelope === "function") {
      const response = await bridge.invokeEnvelope<T>(command, args);
      if (
        response &&
        typeof response === "object" &&
        "__lensInvokeResult" in response
      ) {
        if (
          response.__lensInvokeResult === false &&
          response.code === BACKEND_TIMEOUT_CODE
        ) {
          throw new BackendTimeoutError(
            response.label ?? command,
            typeof response.timeoutMs === "number" ? response.timeoutMs : 0,
            response.message,
          );
        }
        if (
          response.__lensInvokeResult === false &&
          response.code === NOT_ADMITTED_CODE
        ) {
          throw new BackendNotAdmittedError(response.label ?? command, response.message);
        }
        if (response.__lensInvokeResult === false) {
          throw new Error(
            typeof response.message === "string" && response.message
              ? response.message
              : "The request failed.",
          );
        }
        if (response.__lensInvokeResult === true) {
          return response.value;
        }
      }
      return response as unknown as T;
    }
    return bridge.invoke<T>(command, args);
  }
  if (!hasBackendBridge()) {
    throw new Error("The app backend is unavailable right now.");
  }
  return pyInvoke<T>(command, args);
}

export type BackendFallbackPolicy = "always" | "onlyWithoutBackend";

export interface InvokeBackendWithDevFallbackOptions<T> {
  command: WireCommandId;
  args?: Record<string, unknown>;
  timeoutMs?: number;
  label?: string;
  fallback?: (error: unknown) => Promise<T>;
  fallbackPolicy?: BackendFallbackPolicy;
  /** Override dev-runtime detection (tests only). */
  isDevRuntime?: () => boolean;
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
    isDevRuntime = isDevFallbackRuntime,
  } = options;
  try {
    const invoke = invokeBackend<T>(command, args);
    return timeoutMs == null ? await invoke : await withTimeout(invoke, timeoutMs, label);
  } catch (error) {
    if (!fallback) throw error;
    if (!isDevRuntime()) throw error;
    if (fallbackPolicy === "onlyWithoutBackend" && hasBackendBridge()) {
      throw error;
    }
    return fallback(error);
  }
}
