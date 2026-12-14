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

  await expect(page.getByText("Markdown check")).toHaveCSS("font-weight", /^(700|bold)$/);
  await expect(page.locator(".lens-chat-code-block code")).toContainText("lensValue");
  await expect(page.locator(".lens-chat-code-block [class*='tok-']").first()).toBeVisible();
});

test("chat-sim renders polished markdown affordances", async ({ page }) => {
  await page.addInitScript(() => window.localStorage.clear());
  await page.goto("/?chat-sim=1");

  await expect(page.locator("[data-lens-copilot]")).toBeVisible();

  // Fenced code renders as a card with a language-label header.
  await expect(page.locator(".lens-chat-code__lang")).toHaveText("ts");

  // Streamdown resets list markers; our CSS restores real bullets.
  await expect(page.locator(".markdown-body ul").first()).toHaveCSS(
    "list-style-type",
    "disc",
  );
  await expect(page.getByText("first point")).toBeVisible();
  await expect(page.getByText("second point")).toBeVisible();

  // Inline code renders as a chip (distinct from fenced code).
  await expect(
    page.locator(".markdown-body code:not(pre code)", { hasText: "inline code" }),
  ).toBeVisible();

  // Streamdown hardens links into <button data-streamdown="link">; it must
  // still read as an underlined link, not bare text.
  const link = page.locator('.markdown-body [data-streamdown="link"]');
  await expect(link).toHaveText("link");
  await expect(link).toHaveCSS("text-decoration-line", "underline");
});

test("chat-sim renders the busy Queue/Steer affordance in the auxiliary bar", async ({
  page,
}) => {
  await page.addInitScript(() => window.localStorage.clear());
  await page.goto("/?chat-sim=followup");

  const followUp = page.getByRole("group", { name: "Follow-up behavior" });
  await expect(followUp).toBeVisible();
  await expect(
    followUp.getByRole("button", { name: "Use Queue for follow-ups" }),
  ).toHaveAttribute("aria-pressed", "true");

  const composer = page.locator("textarea").last();
  await composer.fill("Redirect the active turn");
  await followUp
    .getByRole("button", { name: "Use Steer for follow-ups" })
    .click();
  await expect(page.getByRole("button", { name: "Steer message" })).toBeVisible();
});

test("jump to latest floats without shortening the transcript or moving the composer", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 480 });
  await page.goto("/?chat-sim=1");
  const messages = page.locator("[data-lens-copilot-messages]");
  const jump = page.locator("[data-lens-jump-to-latest]");
  const composer = page.locator(".lens-composer-shell").first();
  await expect(page.getByText("second point")).toBeVisible();
  await expect(composer).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const geometry = () => messages.evaluate(el => ({
    height: el.clientHeight,
    padding: getComputedStyle(el).paddingBottom,
  }));
  await expect.poll(() => messages.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100);
  const before = await geometry();
  const dock = await composer.boundingBox();
  await messages.evaluate(el => { el.scrollTop = 0; });
  await expect(jump).toBeVisible();
  expect(await geometry()).toEqual(before);
  expect(await composer.boundingBox()).toEqual(dock);
  const caret = (await jump.boundingBox())!;
  expect(caret.y + caret.height).toBeLessThanOrEqual(dock!.y);
  expect(Math.abs(caret.x + caret.width / 2 - dock!.x - dock!.width / 2)).toBeLessThan(2);
  expect(await messages.evaluate((el, rect) =>
    [rect.x - 12, rect.x + rect.width + 12].every(x =>
      el.contains(document.elementFromPoint(x, rect.y + rect.height / 2))), caret)).toBe(true);
  await jump.click();
  await expect(jump).toHaveCount(0);
  await expect.poll(() => messages.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
  expect(await geometry()).toEqual(before);
});
