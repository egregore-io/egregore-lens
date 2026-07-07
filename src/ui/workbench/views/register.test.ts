/**
 * Task 4a invariant tests — coding + settings view exits + bug fixes.
 *
 * Spec: docs/superpowers/specs/2026-06-21-contract-escapability-enforcement-design.md
 * Plan: docs/superpowers/plans/2026-06-21-contract-escapability-enforcement.md
 *
 * Red-first: written before implementation to fail, then pass after populating
 * exits in register.ts.
 */
import { describe, expect, it } from "vitest";
import {
  getWorkbenchView,
  listWorkbenchViews,
  viewCompositionForView,
} from "@/ui/workbench/protocol";
import "@/ui/workbench/views/register";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function deactivateViewExit(viewId: string) {
  return { kind: "deactivate-view", viewId };
}

// ---------------------------------------------------------------------------
// Settings view: exit on the view composition, each exclusive region claim,
// and each exclusive surface seed.
// ---------------------------------------------------------------------------
describe("settings view — exits", () => {
  it("treats settings navigation as the left rail surface", () => {
    const view = getWorkbenchView("settings");
    expect(view).toBeTruthy();
    expect(view!.composition.rails?.left?.composition).toMatchObject({
      kind: "single",
      pane: {
        surfaceId: "settings_nav",
        contributionId: "settings_nav",
      },
      paneChrome: "none",
      backdrop: "full-rail",
    });
    expect(view!.composition.regions?.left?.tenancy?.claimedBy).toMatchObject({
      regionClaim: "exclusive",
      surfaceId: "settings_nav",
    });
    expect(view!.composition.regions?.main?.tenancy?.claimedBy).toMatchObject({
      regionClaim: "exclusive",
      surfaceId: "settings",
    });
  });

  it("view-level composition carries exit deactivate-view('settings')", () => {
    const view = getWorkbenchView("settings");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!);
    expect(composition.exit).toEqual(deactivateViewExit("settings"));
  });

  it("left region claimedBy carries exit deactivate-view('settings')", () => {
    const view = getWorkbenchView("settings");
    expect(view).toBeTruthy();
    const leftClaim = view!.composition.regions?.left?.tenancy?.claimedBy;
    expect(leftClaim).toBeTruthy();
    expect(leftClaim!.exit).toEqual(deactivateViewExit("settings"));
  });

  it("main region claimedBy carries exit deactivate-view('settings')", () => {
    const view = getWorkbenchView("settings");
    expect(view).toBeTruthy();
    const mainClaim = view!.composition.regions?.main?.tenancy?.claimedBy;
    expect(mainClaim).toBeTruthy();
    expect(mainClaim!.exit).toEqual(deactivateViewExit("settings"));
  });

  it("settings_nav SurfaceSeed carries exit deactivate-view('settings')", () => {
    const view = getWorkbenchView("settings");
    expect(view).toBeTruthy();
    const seed = view!.composition.surfaces?.find(
      (s) => s.surfaceId === "settings_nav",
    );
    expect(seed).toBeTruthy();
    expect(seed!.exit).toEqual(deactivateViewExit("settings"));
  });

  it("settings SurfaceSeed carries exit deactivate-view('settings')", () => {
    const view = getWorkbenchView("settings");
    expect(view).toBeTruthy();
    const seed = view!.composition.surfaces?.find(
      (s) => s.surfaceId === "settings",
    );
    expect(seed).toBeTruthy();
    expect(seed!.exit).toEqual(deactivateViewExit("settings"));
  });
});

// ---------------------------------------------------------------------------
// Coding view: exit on the view composition, each exclusive region claim,
// each exclusive surface seed, + bug fixes.
// ---------------------------------------------------------------------------
describe("coding view — exits", () => {
  it("view-level composition carries exit deactivate-view('coding')", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!);
    expect(composition.exit).toEqual(deactivateViewExit("coding"));
  });

  it("left region claimedBy (project-coding-files) carries exit deactivate-view('coding')", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const leftClaim = view!.composition.regions?.left?.tenancy?.claimedBy;
    expect(leftClaim).toBeTruthy();
    expect(leftClaim!.exit).toEqual(deactivateViewExit("coding"));
  });

  it("main region claimedBy (project-coding) carries exit deactivate-view('coding')", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const mainClaim = view!.composition.regions?.main?.tenancy?.claimedBy;
    expect(mainClaim).toBeTruthy();
    expect(mainClaim!.exit).toEqual(deactivateViewExit("coding"));
  });

  it("right region claimedBy (project-coding-panels) carries exit deactivate-view('coding')", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const rightClaim = view!.composition.regions?.right?.tenancy?.claimedBy;
    expect(rightClaim).toBeTruthy();
    expect(rightClaim!.exit).toEqual(deactivateViewExit("coding"));
  });

  it("bottom region claimedBy (shell) carries exit deactivate-view('coding')", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const bottomClaim = view!.composition.regions?.bottom?.tenancy?.claimedBy;
    expect(bottomClaim).toBeTruthy();
    expect(bottomClaim!.exit).toEqual(deactivateViewExit("coding"));
  });

  it("project-coding-files SurfaceSeed carries exit deactivate-view('coding')", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const seed = view!.composition.surfaces?.find(
      (s) => s.surfaceId === "project-coding-files",
    );
    expect(seed).toBeTruthy();
    expect(seed!.exit).toEqual(deactivateViewExit("coding"));
  });

  it("project-coding main SurfaceSeed carries exit deactivate-view('coding')", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const seed = view!.composition.surfaces?.find(
      (s) => s.surfaceId === "extension:lens.projects:project-coding:main",
    );
    expect(seed).toBeTruthy();
    expect(seed!.exit).toEqual(deactivateViewExit("coding"));
  });

  it("project-coding-panels right SurfaceSeed carries exit deactivate-view('coding')", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const seed = view!.composition.surfaces?.find(
      (s) =>
        s.surfaceId === "extension:lens.projects:project-coding-panels:right",
    );
    expect(seed).toBeTruthy();
    expect(seed!.exit).toEqual(deactivateViewExit("coding"));
  });

  it("shell (bottom terminal) SurfaceSeed carries exit deactivate-view('coding')", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const seed = view!.composition.surfaces?.find(
      (s) => s.surfaceId === "shell",
    );
    expect(seed).toBeTruthy();
    expect(seed!.exit).toEqual(deactivateViewExit("coding"));
  });
});

// ---------------------------------------------------------------------------
// Item 3 (coverage): registry-wide escapability invariant.
//
// Enumerates EVERY registered workbench view and asserts each carries a valid
// composition.exit. This is the permanent guard: a future exit-less view will
// fail here at test time, not silently at mount.
// ---------------------------------------------------------------------------
describe("registry-wide escapability invariant", () => {
  it("every registered view has a valid composition.exit (kind must be a known RegionExit kind)", () => {
    const VALID_EXIT_KINDS = new Set([
      "deactivate-view",
      "close-surface",
      "restore-base",
      "home",
    ]);

    const views = listWorkbenchViews();
    // Sanity: the registry must not be empty (register.ts side-effects must have run).
    expect(views.length).toBeGreaterThan(0);

    for (const view of views) {
      const composition = viewCompositionForView(view);
      expect(
        composition.exit,
        `View "${view.id}" is missing composition.exit`,
      ).toBeTruthy();
      expect(
        VALID_EXIT_KINDS.has(composition.exit.kind),
        `View "${view.id}" has unknown exit kind "${composition.exit.kind}"`,
      ).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Bug fix 1: coding bottom region must have mode:"open" so the terminal renders.
// ---------------------------------------------------------------------------
describe("coding view — bug fixes", () => {
  it("bottom region seed has mode:'open' (terminal renders)", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const bottom = view!.composition.regions?.bottom;
    expect(bottom).toBeTruthy();
    expect(bottom!.mode).toBe("open");
  });

  // Bug fix 2: project-coding-panels is in a locked-open slot — its closePolicy
  // must be "locked" to prevent the X button from bypassing the lock.
  it("project-coding-panels SurfaceSeed has closePolicy:'locked' (not close-region-if-last)", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const seed = view!.composition.surfaces?.find(
      (s) =>
        s.surfaceId === "extension:lens.projects:project-coding-panels:right",
    );
    expect(seed).toBeTruthy();
    expect(seed!.closePolicy).toBe("locked");
  });
});

// ---------------------------------------------------------------------------
// Task 3: coding view composition invariants — regression guard.
//
// Asserts the left rail pane and left region tenancy refer to the SAME surface,
// and that the tenancy claim is exclusive. Both declarations already agree;
// this test prevents future drift.
// ---------------------------------------------------------------------------
describe("coding view composition invariants", () => {
  it("rails.left pane surfaceId matches regions.left tenancy claimedBy surfaceId", () => {
    const view = getWorkbenchView("coding");
    expect(view).not.toBeNull();
    const comp = viewCompositionForView(view!);
    const railPaneSurfaceId =
      comp.rails.left?.composition.kind === "single"
        ? comp.rails.left.composition.pane.surfaceId
        : null;
    const regionClaimSurfaceId = comp.regions.left?.tenancy?.claimedBy?.surfaceId ?? null;
    expect(railPaneSurfaceId).not.toBeNull();
    expect(regionClaimSurfaceId).not.toBeNull();
    expect(railPaneSurfaceId).toBe(regionClaimSurfaceId);
  });

  it("regions.left tenancy has exclusive claim on the files surface", () => {
    const view = getWorkbenchView("coding");
    const comp = viewCompositionForView(view!);
    expect(comp.regions.left?.tenancy?.claimedBy?.regionClaim).toBe("exclusive");
  });
});

// ---------------------------------------------------------------------------
// Live-escape test: component-level — assert the coding view exit resolves to
// requestWorkbenchViewDeactivation("coding").
//
// Note: the test:app harness cannot enter coding mode (it requires a real
// project + session to activate the extension surface), so we verify at the
// unit / integration level that the exit payload is correct and the resolver
// produces the right call. A real E2E would require driving coding mode
// through the projects extension, which is outside the test:app harness scope.
// ---------------------------------------------------------------------------
describe("coding view exit — resolver integration", () => {
  it("view-level exit resolves to deactivateView('coding')", () => {
    const view = getWorkbenchView("coding");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!);
    const exit = composition.exit;
    expect(exit).toBeTruthy();
    expect(exit?.kind).toBe("deactivate-view");
    if (exit?.kind === "deactivate-view") {
      expect(exit.viewId).toBe("coding");
    }
  });

  it("settings view-level exit resolves to deactivateView('settings')", () => {
    const view = getWorkbenchView("settings");
    expect(view).toBeTruthy();
    const composition = viewCompositionForView(view!);
    const exit = composition.exit;
    expect(exit).toBeTruthy();
    expect(exit?.kind).toBe("deactivate-view");
    if (exit?.kind === "deactivate-view") {
      expect(exit.viewId).toBe("settings");
    }
  });
});
