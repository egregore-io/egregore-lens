/**
 * Static mutation guard: no production source file may call
 * `replaceRegionSurface("main", …)` outside the explicitly-documented
 * mechanism files.
 *
 * # ALLOW-set rationale
 *
 * (a) Mechanism files — the only legitimate callers in the record-at-navigation
 *     architecture (Tasks 1–11):
 *
 *   • src/stores/workbench/windows/paneNavigation.ts
 *     The shared opener seam.  Contribution panes whose slot is "main" open as
 *     native surfaces (extension-surface, page, etc.) through this single
 *     chokepoint, which is the correct indirection layer.  Navigation recording
 *     happens at the call-sites that drive navigation.to/record, not here.
 *
 *   • src/ui/workbench/routing/viewActivation.ts
 *     The view deactivation fallback.  On DEACTIVATE_VIEW_EVENT, when no saved
 *     layout snapshot is available, `deactivationPlanForComposition` computes a
 *     minimal fallback surface and this file writes it.  This is a repair path
 *     (teardown), not a forward navigation — it must not route through
 *     navigation.to because it runs in the opposite direction.
 *
 * (b) Documented secondary/repair opens:
 *
 *   • src/ui/features/projects/rail/useProjectsRailModel.ts
 *     `closePage()` restores main to `{kind:"chat"}` as a *pre-condition*
 *     before another forward navigation fires (openSettingsPage →
 *     navigation.to(takeover), startNewChat → navigation.reconcile(),
 *     openRailSurface → openExtensionSurface).  It is always a cleanup step,
 *     never a standalone navigation.  The callers are all in this same file and
 *     they all follow up with navigation.to/reconcile, so recording is handled
 *     by those callers.  Rerouting `closePage` through navigation.back() would
 *     mutate the history stack in an unintended direction; the correct fix —
 *     removing `closePage` from the non-session callers now that navigation.to
 *     handles teardown — is deferred to the vocabulary-rename phase (Task 3 of
 *     the view/contract refactor).
 *
 * # How this test locks the invariant
 *
 * If any file outside the ALLOW set introduces a new `replaceRegionSurface("main"…)`
 * call, this test will FAIL and name the offending file.  The developer must
 * either route the new call through `navigation.to` / `navigation.reconcile`, or
 * add the file to the ALLOW set with a comment explaining why the exception is
 * warranted.
 */

import { describe, expect, it } from "vitest";
import { readFileSync, globSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// ALLOW set — exactly the files permitted to call replaceRegionSurface("main"…)
// in production source.  Keep this list as short as possible.
// ---------------------------------------------------------------------------
const ALLOW = new Set<string>([
  // (a) Mechanism: shared opener seam for contribution panes that live in main
  "src/stores/workbench/windows/paneNavigation.ts",
  // (a) Mechanism: view deactivation fallback (teardown, not forward navigation)
  "src/ui/workbench/routing/viewActivation.ts",
  // (b) Secondary repair: closePage() pre-condition before navigation.to/reconcile
  "src/ui/features/projects/rail/useProjectsRailModel.ts",
]);

const PATTERN = /replaceRegionSurface\(\s*["']main["']/;

describe("navMutationGuard", () => {
  it("no production code mutates the main region outside the realizer/documented exceptions", () => {
    const root = join(import.meta.dirname, "../../../../..");

    const files = globSync("src/**/*.{ts,tsx}", { cwd: root });

    const offenders: string[] = [];

    for (const file of files) {
      // Exclude test files — they may set up mock layout state directly.
      if (
        file.endsWith(".test.ts") ||
        file.endsWith(".test.tsx") ||
        file.endsWith(".spec.ts") ||
        file.endsWith(".spec.tsx")
      ) {
        continue;
      }

      if (ALLOW.has(file)) continue;

      const src = readFileSync(join(root, file), "utf8");
      if (PATTERN.test(src)) {
        offenders.push(file);
      }
    }

    expect(
      offenders,
      [
        "The following files call replaceRegionSurface(\"main\", …) outside the approved mechanism.",
        "Route the call through navigation.to(ref) / navigation.reconcile(),",
        "or add the file to the ALLOW set in navMutationGuard.test.ts with justification.",
        "",
        "Offenders:",
        ...offenders.map((f) => `  • ${f}`),
      ].join("\n"),
    ).toEqual([]);
  });
});
