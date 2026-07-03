import { test } from "vitest";
import assert from "node:assert/strict";

import type {
  ActiveProfileResult,
  ProfileMeta,
} from "@/runtime/types/profiles";
import { selectableProfiles } from "@/stores/ai/profiles/backgroundProfiles";
import { ensureActiveProfileMeta } from "./session";

function activeProfile(overrides: Partial<ActiveProfileResult> = {}): ActiveProfileResult {
  const profileId = overrides.profile_id ?? "current:session-123";
  return {
    profile_id: profileId,
    source_profile_id: overrides.source_profile_id ?? profileId,
    matched_profile_id: overrides.matched_profile_id,
    is_saved_match: overrides.is_saved_match ?? false,
    bundle: {
      id: profileId,
      source_profile_id: profileId,
      name: "DS Pro Streaming",
      provider: "opencode-go:deepseek-v4-pro",
      scaffold_profile_id: "default",
      instructions: "",
      scaffolds: ["notes", "files", "tasks", "shell"],
      scaffold_configs: {},
      call_mode: "stream",
      agent_settings: {},
      builtin: false,
      created_at: 10,
      updated_at: 20,
      ...overrides.bundle,
    },
  };
}

test("current session profile overlays are kept as display metadata but hidden from pickers", () => {
  const current = activeProfile();
  const profiles = ensureActiveProfileMeta([], current);

  assert.deepEqual(profiles.map((profile) => profile.id), ["current:session-123"]);
  assert.equal(profiles[0]?.name, "DS Pro Streaming");
  assert.equal(profiles[0]?.provider, "opencode-go:deepseek-v4-pro");
  assert.equal(profiles[0]?.origin, "system");
  assert.deepEqual(selectableProfiles(profiles), []);
});

test("saved active profiles still update existing selectable metadata", () => {
  const existing: ProfileMeta = {
    id: "saved-profile",
    name: "Old",
    provider: "old:model",
    scaffold_profile_id: null,
    scaffolds: [],
    origin: "user",
    created_at: 1,
    updated_at: 1,
  };
  const saved = activeProfile({
    profile_id: "current:draft",
    source_profile_id: "saved-profile",
    matched_profile_id: "saved-profile",
    is_saved_match: true,
    bundle: {
      id: "current:draft",
      source_profile_id: "saved-profile",
      name: "Saved Profile",
      provider: "anthropic:claude",
      scaffold_profile_id: "scaffold-a",
      instructions: "",
      scaffolds: ["shell"],
      scaffold_configs: {},
      call_mode: "stream",
      agent_settings: {},
      builtin: false,
      created_at: 5,
      updated_at: 6,
    },
  });

  const profiles = ensureActiveProfileMeta([existing], saved);

  assert.equal(profiles.length, 1);
  assert.equal(profiles[0]?.id, "saved-profile");
  assert.equal(profiles[0]?.name, "Saved Profile");
  assert.equal(profiles[0]?.origin, "user");
  assert.deepEqual(selectableProfiles(profiles).map((profile) => profile.id), [
    "saved-profile",
  ]);
});
