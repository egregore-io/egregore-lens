// Runs the existing comment suites over the discussions kept in Nexus:
//   vitest run --config src/stores/threads/__tests__/parity.config.mjs <files>
import { mergeConfig } from "vitest/config";
import base from "../../../../vitest.config.ts";

export default mergeConfig(base, {
  root: process.cwd(),
  test: { setupFiles: ["src/stores/threads/__tests__/parity.setup.ts"] },
});
