import type { ToolState } from "./profileModel";
import type { VerdictTone } from "./ProfileParts";

/** The word and tone for each answer the Hub gives. */
export const TOOL_STATE: Readonly<Record<ToolState, { label: string; tone: VerdictTone }>> = {
  allowed: { label: "Allowed", tone: "good" },
  "not-granted": { label: "Not granted", tone: "warn" },
  disabled: { label: "Disabled at Hub", tone: "muted" },
  blocked: { label: "Blocked", tone: "warn" },
  unknown: { label: "Unavailable", tone: "muted" },
};

/** The same, for something a skill asks for that may not exist here at all. */
export const NEED_STATE: Readonly<Record<ToolState | "missing", { label: string; tone: VerdictTone }>> = {
  ...TOOL_STATE,
  missing: { label: "Not on this machine", tone: "warn" },
};
