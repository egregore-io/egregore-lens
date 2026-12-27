import { afterEach, expect, it, vi } from "vitest";
import config from "../vite.config";

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["build", "prealpha-dev", "/stage", false],
  ["build", "prealpha-dev", "", true],
  ["build", "prealpha-dev", "  ", true],
  ["serve", "prealpha-dev", "/stage", true],
  ["build", "nexus", "", false],
  ["build", "", "", false],
] as const)("selects chat for %s %s with runtime '%s'", async (command, flavor, dir, native) => {
  vi.stubEnv("LENS_BUILD_FLAVOR", flavor);
  vi.stubEnv("LENS_BUNDLE_NEXUS_DIR", dir);
  const { define } = await config({ command, mode: "test" });
  expect(define?.__LENS_EGREGORE_CHAT__).toBe(JSON.stringify(native));
  expect(define?.__LENS_EDITOR_PREVIEW__).toBe(JSON.stringify(command === "serve" || flavor === "prealpha-dev"));
});
