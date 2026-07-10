import { describe, expect, it } from "vitest";
import {
  COMPOSER_MODEL_DEFAULT,
  currentComposerModel,
  supportsSteer,
} from "./harnesses";

describe("Nexus harness steer capability", () => {
  it("exposes only the native Claude and Codex lanes", () => {
    expect(supportsSteer("claude")).toBe(true);
    expect(supportsSteer("codex")).toBe(true);
    expect(supportsSteer("hermes")).toBe(false);
    expect(supportsSteer("opencode")).toBe(false);
    expect(supportsSteer(null)).toBe(false);
  });
});

describe("Nexus composer model migration", () => {
  it("moves the retired composer default onto the current live Codex model", () => {
    expect(currentComposerModel("gpt-5-codex")).toBe(COMPOSER_MODEL_DEFAULT);
    expect(currentComposerModel("claude-code:claude-sonnet-5")).toBe(
      "claude-code:claude-sonnet-5",
    );
  });
});
