import { describe, expect, it } from "vitest";
import { supportsSteer } from "./harnesses";

describe("Nexus harness steer capability", () => {
  it("exposes only the native Claude and Codex lanes", () => {
    expect(supportsSteer("claude")).toBe(true);
    expect(supportsSteer("codex")).toBe(true);
    expect(supportsSteer("hermes")).toBe(false);
    expect(supportsSteer("opencode")).toBe(false);
    expect(supportsSteer(null)).toBe(false);
  });
});
