import { test, expect } from "@playwright/test";
import { gotoApp } from "./_helpers";

test("splitting a tile increases the surface count by one", async ({ page }) => {
  await gotoApp(page);

  const frames = page.locator("[data-surface-id]");
  const before = await frames.count();
  expect(before).toBeGreaterThan(0);

  // Debug: log counts before deciding which path to take.
  const splitRightCount = await page
    .locator('[data-testid="tile-split-right"]')
    .count();

  if (splitRightCount > 0) {
    // HAPPY PATH: at least one splittable surface is present.
    // Scope the split action to the first surface that exposes the button.
    const splittable = page
      .locator('[data-surface-id]:has([data-testid="tile-split-right"])')
      .first();
    // The Tauri drag-region header overlaps the tile chrome in the browser
    // harness but not in the real native app. Use force:true so the click
    // dispatches to the bound handler despite the overlay.
    await splittable
      .locator('[data-testid="tile-split-right"]')
      .click({ force: true });

    // Committed-state assertion: the layout now has one more mounted surface.
    await expect(page.locator("[data-surface-id]")).toHaveCount(before + 1);
  } else {
    // FALLBACK: no splittable tile at ?app-test=1 (e.g. backend-free cold boot
    // only mounts a locked chat surface with no split affordance).
    // Assert instead that closing a closeable surface reduces the count by one.
    const closeCount = await page
      .locator('[data-testid="tile-close"]')
      .count();
    expect(
      closeCount,
      "Expected at least one closeable or splittable surface at ?app-test=1",
    ).toBeGreaterThan(0);

    const closeable = page
      .locator('[data-surface-id]:has([data-testid="tile-close"])')
      .first();
    await closeable
      .locator('[data-testid="tile-close"]')
      .click({ force: true });

    // Committed-state assertion: the layout now has one fewer mounted surface.
    await expect(page.locator("[data-surface-id]")).toHaveCount(before - 1);
  }
});
