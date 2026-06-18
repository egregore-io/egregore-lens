import { test, expect } from "@playwright/test";
import { gotoApp } from "./_helpers";

test("command palette opens on Cmd+K, filters, and closes on Escape", async ({ page }) => {
  await gotoApp(page);
  await expect(page.getByTestId("palette-overlay")).toHaveCount(0);

  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByTestId("palette-input")).toBeFocused();

  // Static, backend-free commands always present: "Open Settings", "Reload themes".
  await page.getByTestId("palette-input").fill("settings");
  const items = page.getByTestId("palette-item");
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText("Open Settings");

  await page.keyboard.press("Escape");
  await expect(page.getByTestId("palette-overlay")).toHaveCount(0);
});
