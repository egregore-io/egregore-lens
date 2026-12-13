import { expect, test } from "@playwright/test";

test.use({ hasTouch: true });

for (const tag of ["p", "li", "h3"]) {
  test(`${tag}: reply reveals only the arrow`, async ({ page }) => {
    await page.setContent(`
      <style>:root { --lens-text-primary: white; --lens-focus-ring: white; }</style>
      <${tag} data-list-item-reply>Reply here<button class="lens-list-item-reply">Reply</button></${tag}>`);
    await page.addStyleTag({ path: "src/ui/features/chat/quotes/chat-quotes.css" });
    const block = page.locator("[data-list-item-reply]");
    const arrow = block.getByRole("button");
    async function check(visible: boolean) {
      await expect(arrow).toHaveCSS("opacity", visible ? "1" : "0");
      await expect(block).toHaveCSS("border-width", "0px");
      await expect(block).toHaveCSS("outline-style", "none");
      await expect(block).toHaveCSS("box-shadow", "none");
    }
    await check(false);
    await block.hover();
    await check(true);
    await page.mouse.move(0, 0);
    await page.keyboard.press("Tab");
    await check(true);
    await expect(arrow).toBeFocused();
    await page.keyboard.press("Tab");
    // ListItemReply.test.tsx covers the timer; exercise the same attribute here.
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-lens-phone", "");
      const block = document.querySelector("[data-list-item-reply]")!;
      block.addEventListener("pointerup", () => block.setAttribute("data-reply-hint", ""));
    });
    await check(false);
    await block.tap();
    await check(true);
  });
}
