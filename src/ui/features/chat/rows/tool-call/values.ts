import type { ToolCallChip } from "@/lib/types";

export function paramsAsString(params: Record<string, unknown>): string {
  if (!params || Object.keys(params).length === 0) return "";
  try {
    return JSON.stringify(params, null, 2);
  } catch {
    return String(params);
  }
}

export function rawRequestPayload(chip: ToolCallChip): Record<string, unknown> {
  const params =
    chip.params && typeof chip.params === "object" ? chip.params : {};
  return {
    ...params,
    tool_call_id: chip.toolCallId ?? null,
  };
}

export function stringifyResult(result: unknown): string {
  if (result == null) return "null";
  if (typeof result === "string") return result;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

export function stringParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function stableToolParamsKey(params: Record<string, unknown>): string {
  try {
    return JSON.stringify(params, Object.keys(params).sort());
  } catch {
    return String(params);
  }
}
