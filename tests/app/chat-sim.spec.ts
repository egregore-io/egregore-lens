import { test, expect } from "@playwright/test";

test("chat-sim transcript renders both PACT messages", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.clear());
  await page.goto("/?chat-sim=1");

  // Wait for the chat surface to mount under the workbench shell.
  await expect(page.locator("[data-lens-copilot]")).toBeVisible();

  // Assert the user message text is present in the DOM.
  await expect(page.getByText("Hello from the simulator")).toBeVisible();

  // Assert the assistant message text is present in the DOM.
  await expect(page.getByText("Hi — this is a replayed PACT turn.")).toBeVisible();
});
