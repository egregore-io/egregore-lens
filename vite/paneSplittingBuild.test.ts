import { afterEach, expect, it, vi } from "vitest";
import config from "../vite.config";

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["serve", "", true],
  ["build", "", false],
  ["build", "0", false],
  ["build", "1", true],
] as const)("splitting panes for %s with the variable '%s': %s", async (command, value, splitting) => {
  vi.stubEnv("LENS_PANE_SPLITTING", value);
  const { define } = await config({ command, mode: "test" });
  expect(define?.__LENS_PANE_SPLITTING__).toBe(JSON.stringify(splitting));
});
