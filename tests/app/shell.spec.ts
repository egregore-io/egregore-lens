import { test, expect } from "@playwright/test";
import { gotoApp, presentSurfaces } from "./_helpers";

test("app-test harness mounts the workbench shell", async ({ page }) => {
  await gotoApp(page);
  // The app shell root and the left rail must render on a cold load.
  await expect(page.locator(".lens-app-shell")).toBeVisible();
  await expect(page.locator(".lens-rail-frame")).toBeVisible();
  // BOOT-WIRING PROOF: main.tsx must call installInteractionLogging(), so the
  // recorder exists after a real app load. RED until main.tsx is wired (Step 3a).
  const wired = await page.evaluate(
    () =>
      typeof (window as unknown as { __lensInteractions?: unknown })
        .__lensInteractions !== "undefined",
  );
  expect(wired).toBe(true);
  const present = await presentSurfaces(page);
  expect(Array.isArray(present)).toBe(true);
});
