// LENS_PROBE_EDITOR=1 LENS_PROBE_DRAWERS=1 node tests/browser/mobile-workbench.mjs
import assert from "node:assert/strict";

export async function checkDrawers(page, nav) {
  await nav.getByRole("button", { name: "Chats", exact: true }).tap();
  const chat = page.locator("[data-phone-chats]").getByText("River", { exact: true });
  await chat.tap();
  await chat.waitFor({ state: "hidden" });
  const message = page.locator(".nx-main:visible").getByText("Latest submission", { exact: true });
  await message.waitFor();
  const drawer = page.locator("[data-phone-files-drawer]");
  const { width, height } = page.viewportSize();
  async function check(name) {
    const header = drawer.locator(`[data-phone-drawer-header="${name.toLowerCase()}"]:visible`);
    await header.waitFor();
    const close = header.getByRole("button", { name: "Close " + name + " drawer" });
    await close.waitFor();
    assert.equal(await drawer.locator("[data-phone-drawer-header]:visible").count(), 1);
    assert.equal(await drawer.locator(".lens-surface-frame-row:visible, .lens-files-drawer-head:visible").count(), 0);
    const grip = drawer.locator(".lens-files-grip");
    for (const size of [320, 430, width]) {
      await page.setViewportSize({ width: size, height });
      await grip.tap({ trial: true });
      const frame = await drawer.boundingBox(), head = await header.boundingBox();
      assert(frame.x > 0 && Math.abs(frame.x + frame.width - size) <= 1, JSON.stringify(frame));
      assert(Math.abs(frame.y - head.y) <= 2 && Math.abs(frame.width - head.width) <= 4 && head.height === 48,
        JSON.stringify({ frame, head }));
      assert(await drawer.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      const missed = await header.getByRole("button").evaluateAll(buttons => buttons.filter(button => {
        const b = button.getBoundingClientRect();
        return b.width < 44 || b.height < 44 || b.left < 0 || b.right > innerWidth + 1 ||
          !button.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2));
      }).map(button => button.ariaLabel || button.textContent));
      assert.deepEqual(missed, [], name + " targets at " + size);
    }
    if (process.env.LENS_DRAWER_SHOTS) await page.screenshot({ path: process.env.LENS_DRAWER_SHOTS + "/" + name + ".png" });
    await grip.tap();
    await drawer.getByRole("button", { name: "Restore " + name + " drawer" }).waitFor();
    assert((await drawer.boundingBox()).x <= 1);
    await grip.tap();
    await drawer.getByRole("button", { name: "Expand " + name + " drawer" }).waitFor();
    await close.tap();
    await drawer.waitFor({ state: "hidden" });
    await message.waitFor();
    console.log(name, "drawer passed: touch targets at 320, 430 and", width, "px, expand, restore, close to chat");
  }
  await page.locator(".nx-main:visible .lens-refchip--file").filter({ hasText: "Notes" }).tap();
  await page.getByRole("button", { name: "Open file", exact: true }).tap();
  await drawer.getByRole("button", { name: "Edit file", exact: true }).waitFor();
  await check("Files");
  await page.locator(".nx-main:visible").getByText("Guide", { exact: true }).tap();
  await drawer.frameLocator("iframe").getByText("Guide content").waitFor();
  await check("Browser");
}
