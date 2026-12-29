import { writeFileSync } from "node:fs";

// Vitest's JSON reporter omits unhandled errors. Require a separate completion
// record so a known assertion cannot conceal a rejected promise or interruption.
export default class RunErrors {
  onTestRunEnd(_modules, unhandledErrors, reason) {
    writeFileSync(process.env.LENS_VITEST_ERRORS, JSON.stringify({
      count: unhandledErrors.length, reason,
    }), { flag: "wx" });
  }
}
