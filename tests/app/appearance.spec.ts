import { test, expect } from "@playwright/test";
import { gotoApp } from "./_helpers";

// The appearance store localStorage key (from src/lib/appearance.ts)
const APPEARANCE_STORAGE_KEY = "lens.appearance.v1";

async function openSettings(page: import("@playwright/test").Page): Promise<void> {
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByTestId("palette-input")).toBeFocused();
  await page.getByTestId("palette-input").fill("settings");
  await expect(page.getByTestId("palette-item").first()).toContainText(
    "Open Settings",
  );
  await page.getByTestId("palette-item").first().click();
  // Appearance panel is the default section; wait for the theme buttons.
  await expect(page.getByTestId("appearance-theme-light")).toBeVisible();
}

test("appearance panel is reachable and shows theme chooser", async ({
  page,
}) => {
  await gotoApp(page);
  await openSettings(page);

  await expect(page.getByTestId("appearance-theme-light")).toBeVisible();
  await expect(page.getByTestId("appearance-theme-dark")).toBeVisible();
  await expect(page.getByTestId("appearance-theme-system")).toBeVisible();
});

test("switching to light theme commits data-theme=light on <html>", async ({
  page,
}) => {
  await gotoApp(page);
  await openSettings(page);

  // Start from dark (default); switch to light.
  await page.getByTestId("appearance-theme-light").click();

  // Committed signal 1: document.documentElement.dataset.theme
  const theme = await page.evaluate(
    () => document.documentElement.dataset.theme,
  );
  expect(theme).toBe("light");

  // Committed signal 2: localStorage stores the new themeMode
  const stored = await page.evaluate((key: string) => {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    return (JSON.parse(raw) as { themeMode?: string }).themeMode ?? null;
  }, APPEARANCE_STORAGE_KEY);
  expect(stored).toBe("light");
});

test("switching back to dark theme commits data-theme=dark on <html>", async ({
  page,
}) => {
  await gotoApp(page);
  await openSettings(page);

  await page.getByTestId("appearance-theme-light").click();
  await page.getByTestId("appearance-theme-dark").click();

  const theme = await page.evaluate(
    () => document.documentElement.dataset.theme,
  );
  expect(theme).toBe("dark");

  const stored = await page.evaluate((key: string) => {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    return (JSON.parse(raw) as { themeMode?: string }).themeMode ?? null;
  }, APPEARANCE_STORAGE_KEY);
  expect(stored).toBe("dark");
});

test("translucent sidebar toggle flips aria-checked and commits to localStorage", async ({
  page,
}) => {
  await gotoApp(page);
  await openSettings(page);

  const toggle = page.getByTestId("appearance-translucent-toggle");

  // Read the initial state from the DOM.
  const initialChecked = await toggle.getAttribute("aria-checked");

  // Click the toggle to flip it.
  await toggle.click();

  const afterChecked = await toggle.getAttribute("aria-checked");
  expect(afterChecked).not.toBe(initialChecked);

  // Committed signal: localStorage reflects the flipped value.
  const stored = await page.evaluate((key: string) => {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    return (
      JSON.parse(raw) as { translucentSidebar?: boolean }
    ).translucentSidebar ?? null;
  }, APPEARANCE_STORAGE_KEY);
  const expectedValue = afterChecked === "true";
  expect(stored).toBe(expectedValue);

  // Committed signal 2: document.documentElement.dataset.translucentSidebar
  const domValue = await page.evaluate(
    () => document.documentElement.dataset.translucentSidebar,
  );
  expect(domValue).toBe(afterChecked === "true" ? "true" : "false");
});

test("reset appearance restores defaults (dark theme, translucentSidebar=false)", async ({
  page,
}) => {
  await gotoApp(page);
  await openSettings(page);

  // Change theme and toggle translucent sidebar.
  await page.getByTestId("appearance-theme-light").click();
  await page.getByTestId("appearance-translucent-toggle").click();

  // Now reset.
  await page.getByTestId("appearance-reset").click();

  // Committed signal: data-theme reverts to "dark" (DEFAULT_APPEARANCE.themeMode).
  const theme = await page.evaluate(
    () => document.documentElement.dataset.theme,
  );
  expect(theme).toBe("dark");

  // Committed signal: translucentSidebar reverts to false.
  const translucentDom = await page.evaluate(
    () => document.documentElement.dataset.translucentSidebar,
  );
  expect(translucentDom).toBe("false");

  // Committed signal: localStorage matches defaults.
  const stored = await page.evaluate((key: string) => {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as {
      themeMode?: string;
      translucentSidebar?: boolean;
    };
  }, APPEARANCE_STORAGE_KEY);
  expect(stored?.themeMode).toBe("dark");
  expect(stored?.translucentSidebar).toBe(false);
});
