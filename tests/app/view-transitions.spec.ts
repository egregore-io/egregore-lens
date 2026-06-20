import { test, expect } from "@playwright/test";

// Every workbench surface renders through the SurfaceResolver seam, which wraps
// it in <ViewTransition fill> (.lens-view-enter[data-fill="true"]) so it FADES in
// on mount/swap. Surfaces fade only (opacity) — never transform — because a
// transform on the wrapper would establish a containing block that re-anchors
// position:fixed descendants (e.g. a chat control overlay) to the surface during
// entry. The directional slide is reserved for non-fill content blocks. The seam
// is the SINGLE ownership point for view transitions — no page-local/overlay wrappers.
test("workbench surfaces transition from one seam, with no nesting", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.clear());
  await page.goto("/?app-test=1");

  const entering = page.locator(".lens-view-enter").first();
  await expect(entering).toBeVisible();
  // Surfaces animate opacity-only (lens-view-fade), NOT the transform slide, so
  // fixed descendants are never re-anchored to the surface wrapper.
  await expect(entering).toHaveCSS("animation-name", "lens-view-fade");
  // Surface wrappers fill their tile so inner scroll/virtualization keeps a height.
  await expect(entering).toHaveAttribute("data-fill", "true");

  // Single ownership point: EVERY .lens-view-enter is a surface-seam wrapper
  // (carries data-fill). A page-local / overlay wrapper would lack data-fill —
  // this fails if any creep back in.
  await expect(page.locator(".lens-view-enter:not([data-fill='true'])")).toHaveCount(0);
  // No nesting: a .lens-view-enter inside another would double-animate.
  await expect(page.locator(".lens-view-enter .lens-view-enter")).toHaveCount(0);
});
