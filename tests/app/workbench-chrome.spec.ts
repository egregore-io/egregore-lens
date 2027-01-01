import { test, expect } from "@playwright/test";
import { gotoApp, presentSurfaces } from "./_helpers";

// Committed rail-open signal: the layout mounts a `div.lens-tiled-rail`
// (data-lens-slot="rail") when the left region is open, and removes it when
// closed. We assert that element's presence/absence — not button state.

test("rail toggle collapses and restores the left rail", async ({ page }) => {
  await gotoApp(page);

  // Verify rail is open on cold boot (default layout has left region "open").
  await expect(page.locator(".lens-tiled-rail")).toBeVisible();

  // The rail-toggle is a header control (header z-index:50) and is the topmost
  // element at its own center — a real click lands (verified via elementFromPoint).
  await page.getByTestId("rail-toggle").click();

  // Committed signal: the tiled rail div is gone from the DOM.
  await expect(page.locator(".lens-tiled-rail")).toHaveCount(0);

  // Click again — rail should be restored.
  await page.getByTestId("rail-toggle").click();

  // Committed signal: tiled rail div is back.
  await expect(page.locator(".lens-tiled-rail")).toBeVisible();
});

test("File menu trigger opens dropdown and Hide sidebar item toggles the rail", async ({
  page,
}) => {
  await gotoApp(page);

  // Rail is open on cold boot.
  await expect(page.locator(".lens-tiled-rail")).toBeVisible();

  // Open the TitleBar File menu.
  await page.getByTestId("titlebar-file-menu").click();

  // Committed signal that dropdown is open: a menu item with text "Hide sidebar"
  // is visible (Radix DropdownMenuContent enters the DOM on open).
  const hideSidebarItem = page.getByRole("menuitem", { name: "Hide sidebar" });
  await expect(hideSidebarItem).toBeVisible();

  // Click "Hide sidebar" — same toggle path as the header rail button.
  await hideSidebarItem.click();

  // Committed signal: the tiled rail div is gone from the DOM.
  await expect(page.locator(".lens-tiled-rail")).toHaveCount(0);
});

test("File menu opens Logs in the workbench", async ({ page }) => {
  await gotoApp(page);

  await page.getByTestId("titlebar-file-menu").click();
  const logsItem = page.getByRole("menuitem", { name: "Logs" });
  await expect(logsItem).toBeVisible();
  await logsItem.click();

  await expect(page.locator('[data-surface-kind="logs"]')).toBeVisible();
  await expect(page.getByText("app test log index ready")).toBeVisible();
  await expect(page.getByText(/pyturso is not installed/i)).toHaveCount(0);

  const messageSize = await page
    .locator(".lens-logs-line-message")
    .first()
    .evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));
  expect(messageSize).toBeGreaterThanOrEqual(13);

  const levelColor = await page
    .locator(".lens-logs-line-level")
    .first()
    .evaluate((element) => getComputedStyle(element).color);
  const messageColor = await page
    .locator(".lens-logs-line-message")
    .first()
    .evaluate((element) => getComputedStyle(element).color);
  expect(levelColor).not.toBe(messageColor);
});

test("New-pane picker converts a picker surface to explorer", async ({
  page,
}) => {
  await gotoApp(page);

  // Baseline: record the initial surface set.
  const initial = await presentSurfaces(page);

  // The "New pane" (+) button only appears in HeaderEditorTabs when the right
  // region has at least one surface. Open a context surface via the File menu
  // first so the right panel becomes active.
  await page.getByTestId("titlebar-file-menu").click();
  const contextExplorerItem = page.getByRole("menuitem", {
    name: "Context Explorer",
    exact: true,
  });
  await expect(contextExplorerItem).toBeVisible();
  await contextExplorerItem.click();

  // Wait for the context surface to mount in the right region.
  await expect(page.locator('[data-surface-kind="context"]')).toBeVisible();

  // The "New pane" (+) button should now be visible.
  const addPaneBtn = page.getByTestId("header-add-pane");
  await expect(addPaneBtn).toBeVisible();

  // Click "New pane" → opens a picker surface in the right region. It is a
  // header control (header z-index:50), clickable without force.
  await addPaneBtn.click();

  // Committed signal: the folders of the page are there.
  const filesFolder = page.locator(".lens-new-pane").getByRole("button", { name: "Files", exact: true });
  await expect(filesFolder).toBeVisible();

  // Click the Files folder — calls layout.convertSurface which replaces the
  // picker surface with an explorer surface in the same slot.
  await filesFolder.click();

  // Committed signal: an explorer surface is now mounted; the picker surface
  // for that slot is gone (net count stays the same — convert, not add).
  await expect(page.locator('[data-surface-kind="explorer"]')).toBeVisible();

  // presentSurfaces should no longer contain any (picker) entry and should
  // gain an (explorer) entry compared to the initial set.
  const after = await presentSurfaces(page);
  const hasPicker = after.some((s) => s.includes("(picker)"));
  const hasExplorer = after.some((s) => s.includes("(explorer)"));
  expect(hasPicker).toBe(false);
  expect(hasExplorer).toBe(true);
  // Sanity: something changed from the initial set.
  expect(after).not.toEqual(initial);
});
