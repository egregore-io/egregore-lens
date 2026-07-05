/**
 * Durable regression tests for the CreateProject and SessionDetails overlays
 * migrated to the unified overlay subsystem.
 *
 * Both overlays must open via the overlay store (registered via registerDefaultOverlays),
 * render inside OverlayHost's band portal, and close on backdrop/Escape/button.
 */
import { test, expect } from "@playwright/test";
import { gotoApp } from "./_helpers";

// ---------------------------------------------------------------------------
// CreateProject overlay
// ---------------------------------------------------------------------------

test("Create project overlay opens, shows modal, and closes on Escape", async ({
  page,
}) => {
  await gotoApp(page);

  // The "Create project" button lives in the Projects rail section header.
  // It is always visible when the rail is open (default layout).
  const createBtn = page.getByRole("button", { name: "Create project" });
  await expect(createBtn).toBeVisible();

  // Modal must NOT be present before clicking.
  await expect(page.locator(".lens-create-project-overlay")).toHaveCount(0);

  await createBtn.click();

  // After clicking, the overlay opens via OverlayHost + the overlay band wrapper.
  const modal = page.locator(".lens-create-project-overlay");
  await expect(modal).toBeVisible();

  // Name input is present and auto-focused.
  const nameInput = modal.locator(".lens-create-project-input");
  await expect(nameInput).toBeVisible();

  // Pressing Escape dismisses the overlay (OverlayHost's global Escape listener).
  await page.keyboard.press("Escape");
  await expect(page.locator(".lens-create-project-overlay")).toHaveCount(0);
});

test("Create project modal stays mounted during internal form interactions (Codex c_593511)", async ({
  page,
}) => {
  await gotoApp(page);

  // Open the overlay through the real OverlayHost path.
  await page.getByRole("button", { name: "Create project" }).click();

  const modal = page.locator(".lens-create-project-overlay");
  await expect(modal).toBeVisible();

  // 1. Click the name input — this is an inside-modal click that bubbles up to
  //    the .lens-overlay-band scrim; target !== currentTarget so it must NOT
  //    dismiss the overlay.
  const nameInput = modal.locator(".lens-create-project-input");
  await nameInput.click();
  await expect(modal).toBeVisible();

  // 2. Type into the input. If the overlay were dismissed on the click the
  //    fill would throw; modal must still be mounted here.
  await nameInput.fill("My Test Project");
  await expect(modal).toBeVisible();

  // 3. Click the "Name" label text inside the form panel — another internal
  //    element whose mousedown bubbles to the scrim but has target ≠ currentTarget.
  const nameLabel = modal.locator(".lens-create-project-label").first();
  await nameLabel.click();
  await expect(modal).toBeVisible();

  // 4. Click a color swatch inside the customization section — a child button
  //    that must not collapse the modal.
  const firstSwatch = modal.locator(".lens-project-swatch").first();
  await firstSwatch.click();
  await expect(modal).toBeVisible();

  // 5. Real dismiss: click Cancel. The modal must close.
  await modal.locator(".lens-create-project-cancel").click();
  await expect(page.locator(".lens-create-project-overlay")).toHaveCount(0);
});

test("Create project overlay closes on Cancel button click", async ({
  page,
}) => {
  await gotoApp(page);

  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.locator(".lens-create-project-overlay")).toBeVisible();

  // Click the Cancel button inside the modal.
  const cancelBtn = page.locator(".lens-create-project-cancel");
  await expect(cancelBtn).toBeVisible();
  await cancelBtn.click();

  await expect(page.locator(".lens-create-project-overlay")).toHaveCount(0);
});

test("Create project overlay closes on X button", async ({ page }) => {
  await gotoApp(page);

  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.locator(".lens-create-project-overlay")).toBeVisible();

  // Click the X (close) button inside the modal (not the TitleBar window-close).
  const closeBtn = page
    .getByRole("dialog", { name: "Create project" })
    .getByRole("button", { name: "Close" });
  await expect(closeBtn).toBeVisible();
  await closeBtn.click();

  await expect(page.locator(".lens-create-project-overlay")).toHaveCount(0);
});

// ---------------------------------------------------------------------------
// SessionDetails overlay
// ---------------------------------------------------------------------------

test("Session details overlay opens from conversation menu and closes on Escape", async ({
  page,
}) => {
  await gotoApp(page);

  // The session details are accessible via the ⋯ conversation menu in the header.
  // It appears when the main region has a chat surface (default in app-test).
  const menuTrigger = page.getByTitle("Conversation menu");
  await expect(menuTrigger).toBeVisible();

  // Session details modal must NOT be present before clicking.
  await expect(page.locator(".lens-header-session-overlay")).toHaveCount(0);

  await menuTrigger.click();

  // Wait for the dropdown to open, then click "Details".
  const detailsItem = page.getByRole("menuitem", { name: "Details" });
  await expect(detailsItem).toBeVisible();
  await detailsItem.click();

  // The session details overlay should now be visible via OverlayHost.
  const sessionModal = page.locator(".lens-header-session-overlay");
  await expect(sessionModal).toBeVisible();

  // The panel title should be visible.
  await expect(
    sessionModal.getByRole("heading", { name: "Session brief" }),
  ).toBeVisible();

  // Pressing Escape closes the overlay.
  await page.keyboard.press("Escape");
  await expect(page.locator(".lens-header-session-overlay")).toHaveCount(0);
});

test("Session details overlay closes on Close button", async ({ page }) => {
  await gotoApp(page);

  // Open via conversation menu.
  await page.getByTitle("Conversation menu").click();
  await page.getByRole("menuitem", { name: "Details" }).click();
  await expect(page.locator(".lens-header-session-overlay")).toBeVisible();

  // Click the "Close" button in the modal footer.
  const closeBtn = page.locator(".lens-header-session-close");
  await expect(closeBtn).toBeVisible();
  await closeBtn.click();

  await expect(page.locator(".lens-header-session-overlay")).toHaveCount(0);
});

test("Session details overlay closes on backdrop click", async ({ page }) => {
  await gotoApp(page);

  await page.getByTitle("Conversation menu").click();
  await page.getByRole("menuitem", { name: "Details" }).click();

  const overlay = page.locator(".lens-header-session-overlay");
  await expect(overlay).toBeVisible();

  // Click the OverlayHost-owned backdrop, not the pointer-transparent inner
  // modal wrapper.
  const backdrop = page.locator(
    '.lens-overlay-band[data-overlay-kind="session-details"]',
  );
  await backdrop.click({ position: { x: 5, y: 5 } });

  await expect(page.locator(".lens-header-session-overlay")).toHaveCount(0);
});
