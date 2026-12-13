import assert from "node:assert/strict";
import { openEditorFixture } from "./phone-line-comments.mjs";

export async function checkEditCaret(page, nav) {
  const name = await openEditorFixture(page, nav);
  await page.getByRole("button", { name: "Edit file", exact: true }).tap({ timeout: 12000 });
  await page.getByRole("button", { name: "Edit on disk" }).tap();
  const editor = page.getByRole("textbox", { name: "Edit /fixture/" + name });
  await editor.waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.touchscreen.tap(190, 670);
  const cursor = ".cm-focused .cm-cursor-primary";
  await page.waitForFunction(selector => document.querySelector(selector)?.getBoundingClientRect().top > 600, cursor);
  const position = () => editor.evaluate(el => {
    const selection = getSelection();
    if (document.activeElement !== el || !selection.isCollapsed || !el.contains(selection.focusNode)) return null;
    return [el.querySelector(".cm-activeLine").textContent, selection.focusOffset];
  });
  const original = await position();
  assert(original, "Edit must own the caret");
  await page.setViewportSize({ width: 390, height: 430 });
  await page.waitForFunction(selector => {
    const el = document.querySelector(selector);
    if (!el) return false;
    const caret = el.getBoundingClientRect();
    const pane = el.closest(".cm-scroller").getBoundingClientRect();
    return visualViewport.height === 430 && caret.height > 0 &&
      caret.top >= pane.top && caret.bottom <= Math.min(pane.bottom, visualViewport.height);
  }, cursor);
  assert.deepEqual(await position(), original, "Showing the keyboard must not move the insertion point");
  console.log(name, "390px touch: Edit caret above keyboard passed");
}
