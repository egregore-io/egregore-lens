import { logRendererEvent } from "@/lib/rendererLog";

export function traceWorkspace(message: string, details?: Record<string, unknown>): void {
  logRendererEvent("DEBUG", "lens.workspace", message, { details });
  const debugWindow = window as typeof window & {
    __lensDevTrace?: (level: string, message: string, details?: unknown) => void;
  };
  debugWindow.__lensDevTrace?.("workspace", message, details);
  if (!debugWindow.__lensDevTrace) {
    console.warn(`[lens-workspace] ${message}`, details ?? {});
  }
}

export function traceToolEvent(message: string, details?: Record<string, unknown>): void {
  traceWorkspace(`tool-event ${message}`, details);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function stringFromUnknown(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function numberFromUnknown(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
