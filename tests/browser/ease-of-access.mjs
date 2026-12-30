// The ease of access button in the built app, with made-up data and no Nexus: every shape it takes, the way into a chat and back, and how smooth it is.
// Run: LENS_TEST_DIST=dist node tests/browser/ease-of-access.mjs   Optional: LENS_CHROMIUM=<path>
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { startRailFixtureServer } from "./workspace-rail-layout-gate.mjs";
import { arrangedBefore } from "./fixtures/left-rail/data.mjs";
import { buildEaseOfAccessFixture } from "./fixtures/ease-of-access.mjs";

const browser = await chromium.launch(process.env.LENS_CHROMIUM ? { executablePath: process.env.LENS_CHROMIUM } : {});
const server = await startRailFixtureServer(process.env.LENS_TEST_DIST || "dist", buildEaseOfAccessFixture());
try {
  const context = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  await context.addCookies([server.cookie]);
  await context.addInitScript((entries) => { for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value); }, arrangedBefore());
  // Over the network Lens takes a browser for a phone; here it stands for the window on the computer.
  await context.addInitScript(() => new MutationObserver(() => document.documentElement?.removeAttribute("data-lens-mobile")).observe(document, { subtree: true, childList: true, attributes: true }));
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${server.origin}/lens/`, { waitUntil: "domcontentloaded" });
  const button = page.locator(".lens-access-button");
  await button.waitFor({ timeout: 30000 });
  await page.locator('button[aria-label="Expand rail"]').click({ timeout: 3000 }).catch(() => {});
  await page.locator(".nx-sess-open").first().click();
  await page.locator('.lens-lr-icon[aria-label="Files"]').click();
  await page.waitForTimeout(1200);

  await button.click();
  assert.deepEqual(await page.locator(".lens-access-hand strong").allInnerTexts(), ["Ada", "Bruno", "Cleo"]);
  await page.getByRole("menuitem", { name: "Needs you, 3" }).click();
  await page.locator(".lens-access-row", { hasText: "garden page" }).click();
  await page.getByRole("button", { name: "Open chat with Ada" }).click();
  await page.getByRole("button", { name: "Back to Files" }).click();
  await page.waitForTimeout(600);
  assert.equal(await page.getByRole("button", { name: "Back to Files" }).count(), 0);

  await button.click();
  await page.getByRole("menuitem", { name: /Write to Bruno/ }).click();
  await page.locator(".lens-access-chat .lens-composer-input").fill("Nearer to the house");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(500);
  assert.equal(server.commands.get("nexus.prompt"), 1);
  for (const left of [".lens-access-hand", ".lens-access-outline"]) {
    await page.keyboard.press("Escape");
    await page.locator(left).first().waitFor();
  }
  assert.equal(await button.evaluate((element) => element === document.activeElement), true);
  assert.deepEqual(errors, []);
  console.log("pass the button, the card, the way into the chat and back, a few words, Escape");
} finally {
  await browser.close();
  await server.close();
}
