import type { ProfileBundle } from "@/ports";

export const EMPTY_PROFILE_BUNDLE: ProfileBundle = {
  id: "",
  name: "",
  provider: "",
  scaffold_profile_id: null,
  instructions: "",
  scaffolds: [],
  scaffold_configs: {},
  call_mode: "call",
  agent_settings: {},
  builtin: false,
  created_at: 0,
  updated_at: 0,
};

export const REASONING_EFFORT_OPTIONS = [
  ["auto", "Auto"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra High"],
  ["minimal", "Minimal"],
  ["none", "None"],
] as const;

export const DEFAULT_SCAFFOLD_PROFILE_ID = "default";
export const DEFAULT_OVERSEER_PROFILE_ID = "overseer-default";
