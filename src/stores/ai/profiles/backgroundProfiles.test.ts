import { test } from "vitest";
import assert from "node:assert/strict";

import {
  isBackgroundProfile,
  isBackgroundProfileId,
  selectableProfiles,
} from "./backgroundProfiles";

test("lens- prefixed built-ins are background", () => {
  assert.equal(isBackgroundProfileId("lens-action-board-assistant"), true);
  assert.equal(isBackgroundProfileId("lens-anything"), true);
});

test("`:`-namespaced ids are background (concierge + per-session current overlay)", () => {
  assert.equal(isBackgroundProfileId("project-concierge:b03a5443dcbc"), true);
  assert.equal(isBackgroundProfileId("current:62c1ade58e0a"), true);
});

test("bare uuid / name profiles are user-selectable", () => {
  assert.equal(isBackgroundProfileId("89797106bbe74ab2a1baddcd1a14c86a"), false);
  assert.equal(isBackgroundProfileId("DS Pro Streaming"), false);
});

test("selectableProfiles drops background entries, preserves user ones + order", () => {
  const profiles = [
    { id: "lens-action-board-assistant", name: "Action Board Assistant" },
    { id: "89797106", name: "Kimi 2.6" },
    { id: "project-concierge:abc", name: "Concierge" },
    { id: "current:sess1", name: "DS Pro Streaming" },
    { id: "f13c4283", name: "DS Flash" },
  ];
  assert.deepEqual(
    selectableProfiles(profiles).map((profile) => profile.id),
    ["89797106", "f13c4283"],
  );
});

test("typed origin wins over the id heuristic", () => {
  assert.equal(isBackgroundProfile({ id: "lens-legacy", origin: "user" }), false);
  assert.equal(isBackgroundProfile({ id: "bare-uuid", origin: "extension" }), true);
  assert.equal(isBackgroundProfile({ id: "bare-uuid", origin: "system" }), true);
});

test("isBackgroundProfile falls back to the id heuristic when origin is absent", () => {
  assert.equal(isBackgroundProfile({ id: "lens-action-board-assistant" }), true);
  assert.equal(isBackgroundProfile({ id: "89797106" }), false);
});

test("selectableProfiles keys on origin when present, ignoring the id", () => {
  const profiles = [
    { id: "lens-legacy", origin: "user" as const },
    { id: "bare", origin: "extension" as const },
    { id: "89797106", origin: "user" as const },
  ];
  assert.deepEqual(
    selectableProfiles(profiles).map((p) => p.id),
    ["lens-legacy", "89797106"],
  );
});
