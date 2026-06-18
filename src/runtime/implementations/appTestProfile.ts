import type {
  ActiveProfileResult,
} from "@/runtime/types/profiles";
import type { InitResult } from "@/runtime/implementations/tauriCommands";

const PROFILE_ID = "app-test-profile";
const NOW = 1_781_250_000_000;

export const TEST_ACTIVE_PROFILE: ActiveProfileResult = {
  profile_id: PROFILE_ID,
  matched_profile_id: PROFILE_ID,
  is_saved_match: true,
  bundle: {
    id: PROFILE_ID,
    name: "App test profile",
    provider: "openai:gpt-4o-mini",
    scaffold_profile_id: null,
    instructions: "Backend-free app test profile.",
    scaffolds: [],
    scaffold_configs: {},
    call_mode: "call",
    agent_settings: {},
    builtin: false,
    created_at: NOW,
    updated_at: NOW,
  },
};

export const TEST_APPLY_RESULT: InitResult = {
  agent_id: "app-test-agent",
  provider: TEST_ACTIVE_PROFILE.bundle.provider,
  scaffolds: [],
  snapshot: {
    episode: 1,
    scaffolds: [],
    history: [],
    active: null,
    provider: TEST_ACTIVE_PROFILE.bundle.provider,
    messages: [],
    tool_calls: [],
    usage: {
      input: 0,
      output: 0,
      total: 0,
      last_input: 0,
      last_output: 0,
      loaded: 0,
      provider_requests: 0,
      outbound_ai_requests: 0,
    },
  },
  session_id: "app-test-session",
  running: false,
  profile_id: PROFILE_ID,
  profile_bundle: TEST_ACTIVE_PROFILE.bundle as unknown as Record<string, unknown>,
};
