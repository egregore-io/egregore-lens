import { expect, test } from "@playwright/test";

test("File Notes: the textarea and inline mention ink wrap in the same space", async ({page}) => {
  await page.setContent(`
    <style>:root { --lens-space-2: 8px; } * { box-sizing: border-box }</style>
    <div class="file-preview-body" data-left-pane-open="false" data-comments-pane-open="true" style="height:600px">
      <main></main><div class="explorer-comments-resize-handle"></div>
      <aside class="lens-file-comment-panel review-rail" data-file-notes="dock">
        <div class="file-notes-body"><div class="file-note-card">
          <div class="lens-comments-composer"><span class="lens-comments-mention-field">
            <textarea class="lens-comments-input" rows="3"></textarea>
            <div class="lens-comments-mention-ink"><span class="lens-comments-mention-chip">@triage</span> is this done? how does this work?</div>
          </span></div>
        </div></div>
      </aside>
    </div>`);
  for (const file of ["comments/file-comments", "comments/comment-threads", "explorer/review/ReviewLayer", "explorer/ExplorerSurface"])
    await page.addStyleTag({ path: "src/ui/features/" + file + ".css" });
  const input = page.locator("textarea");
  for (const width of [220, 370]) {
    await page.locator("aside").evaluate((el,w) => el.parentElement!.style.setProperty("--explorer-comments-width", w + "px"), width);
    await input.fill("@triage is this done? how does this work?");
    const initial = await input.evaluate(el => el.clientHeight);
    await expect(input).toHaveCSS("resize", "none");
    expect(await input.evaluate(el => el.offsetWidth)).toBe(await page.locator(".lens-comments-mention-ink").evaluate(el => el.offsetWidth));
    await input.fill("@triage " + "How does this work? ".repeat(16));
    expect(await input.evaluate(el => el.clientHeight)).toBeGreaterThan(initial);
    expect(await input.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  const reader = page.locator("main");
  const docked = await reader.evaluate(el => el.clientWidth);
  await page.locator("aside").evaluate(el => el.dataset.fileNotes = "float");
  expect(await reader.evaluate(el => el.clientWidth)).toBeGreaterThan(docked);
  await page.setViewportSize({ width: 390, height: 620 });
  await page.evaluate(() => {
    document.documentElement.dataset.lensPhone = "";
    document.querySelector("aside")!.dataset.fileNotes = "dock";
  });
  await expect(page.locator("aside")).toHaveCSS("position", "absolute");
  expect(await input.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});
