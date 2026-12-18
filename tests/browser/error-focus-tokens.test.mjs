// T-1717: error labels and the PDF Find focus ring read foundation tokens that
// once had no definition, so they silently fell back to body ink and no ring.
// Load the real foundation and component stylesheets into Chromium and check
// the computed styles in both palettes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const STYLES = [
  'src/ui/design/foundations/tokens.css',
  'plugins/lens.nexus/ui/components/access/access.css',
  'src/ui/features/comments/comment-threads.css',
  'src/ui/features/explorer/pdf/PdfEditor.css',
];

const FIXTURE = `
  <body style="color: var(--lens-text-primary); background: var(--lens-bg-primary)">
    <p class="nx-ax-err" role="alert">Access refused</p>
    <div class="lens-comments"><div class="lens-comments-notice" data-tone="error" role="alert">Not saved.</div></div>
    <div class="pdf-find-wrap"><input class="pdf-find-input" aria-label="Find in PDF"></div>
    <span id="danger" style="color: var(--lens-danger)">danger</span>
    <span id="ring-dark" style="color: color-mix(in srgb, var(--lens-accent) 55%, transparent)">ring</span>
    <span id="ring-light" style="color: color-mix(in srgb, var(--lens-accent) 50%, transparent)">ring</span>
  </body>`;

const browser = await chromium.launch({ headless: true });
try {
  for (const theme of ['dark', 'light']) {
    await test(`${theme}: error labels use the danger colour and PDF Find keeps its focus ring`, async () => {
      const page = await browser.newPage();
      await page.setContent(FIXTURE);
      if (theme === 'light') await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
      for (const path of STYLES) await page.addStyleTag({ path });

      const color = (sel) => page.$eval(sel, (el) => getComputedStyle(el).color);
      const body = await color('body');
      const danger = await color('#danger');
      assert.notEqual(danger, body, 'palette danger differs from body ink');

      for (const sel of ['.nx-ax-err', '.lens-comments-notice[data-tone="error"]']) {
        assert.equal(await color(sel), danger, `${sel} colour`);
      }
      assert.equal(
        await page.$eval('.lens-comments-notice', (el) => getComputedStyle(el).borderTopColor),
        danger,
        'comment error border',
      );

      const wrapShadow = () => page.$eval('.pdf-find-wrap', (el) => getComputedStyle(el).boxShadow);
      assert.equal(await wrapShadow(), 'none', 'no ring before focus');
      await page.focus('.pdf-find-input');
      const ring = await color(theme === 'light' ? '#ring-light' : '#ring-dark');
      assert.equal(await wrapShadow(), `${ring} 0px 0px 0px 2px`, 'focused PDF Find ring');

      await page.close();
    });
  }
} finally {
  await browser.close();
}
