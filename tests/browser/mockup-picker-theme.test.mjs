// T-1727: electron/mockupPicker.cjs and mockupEditEngine.cjs apply resolved Lens
// accent, contrast, and scale ONLY to the injected picker/edit overlays while
// keeping authored document art completely untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';

const require = createRequire(import.meta.url);
const { mockupPicker, sanitizePickerTheme } = require('../../electron/mockupPicker.cjs');
const { mockupEditEngine } = require('../../electron/mockupEditEngine.cjs');

const AUTHORED_PAGE = `<!doctype html>
<html>
  <head>
    <style>
      :root { --brand: #ec4899; }
      body { margin: 0; padding: 48px; background: rgb(252, 231, 243); color: rgb(131, 24, 67); font: 400 19px/1.4 Georgia, serif; }
      h1 { margin: 0; font-size: 32px; color: var(--brand); }
    </style>
  </head>
  <body>
    <h1 id="hero">Authored Mock-up Heading</h1>
  </body>
</html>`;

const browser = await chromium.launch({ headless: true });
try {
  await test('picker outline & tag follow Lens accent, contrast, and scale without altering document art', async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(AUTHORED_PAGE);

    const artBefore = await page.evaluate(() => {
      const h1 = document.getElementById('hero');
      return {
        bodyBg: getComputedStyle(document.body).backgroundColor,
        bodyFont: getComputedStyle(document.body).fontSize,
        h1Color: getComputedStyle(h1).color,
        h1Font: getComputedStyle(h1).fontSize,
        brand: getComputedStyle(document.documentElement).getPropertyValue('--brand').trim(),
      };
    });

    const armAndMeasure = async (rawTheme) => {
      const theme = sanitizePickerTheme(rawTheme);
      const code = `${mockupEditEngine.toString()};\n(${mockupPicker.toString()})("n:", true, [], undefined, [], null, ${JSON.stringify(theme)});`;
      await page.addScriptTag({ content: code });
      const box = await page.locator('#hero').boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      return page.evaluate(() => {
        const overlays = [...document.documentElement.children].filter(
          (el) => el.tagName === 'DIV' && el.style.position === 'fixed',
        );
        const outline = overlays.at(-1);
        const tag = outline.querySelector('span');
        const h1 = document.getElementById('hero');
        return {
          outlineColor: getComputedStyle(outline).outlineColor,
          tagBg: getComputedStyle(tag).backgroundColor,
          tagColor: getComputedStyle(tag).color,
          tagFontSize: parseFloat(getComputedStyle(tag).fontSize),
          artAfter: {
            bodyBg: getComputedStyle(document.body).backgroundColor,
            bodyFont: getComputedStyle(document.body).fontSize,
            h1Color: getComputedStyle(h1).color,
            h1Font: getComputedStyle(h1).fontSize,
            brand: getComputedStyle(document.documentElement).getPropertyValue('--brand').trim(),
          },
        };
      });
    };

    const at14 = await armAndMeasure({ accent: '#16a34a', onAccent: '#ffffff', scale: 14 / 17 });
    const at24 = await armAndMeasure({ accent: '#d97706', onAccent: '#111111', scale: 24 / 17 });

    assert.equal(at14.outlineColor, 'rgb(22, 163, 74)');
    assert.equal(at14.tagBg, 'rgb(22, 163, 74)');
    assert.equal(at14.tagColor, 'rgb(255, 255, 255)');
    assert.equal(at24.outlineColor, 'rgb(217, 119, 6)');
    assert.equal(at24.tagBg, 'rgb(217, 119, 6)');
    assert.equal(at24.tagColor, 'rgb(17, 17, 17)');
    assert.ok(at14.tagFontSize < at24.tagFontSize, `expected scaled tag font: ${at14.tagFontSize} < ${at24.tagFontSize}`);

    // Authored document art must remain bit-for-bit identical.
    assert.deepEqual(at14.artAfter, artBefore);
    assert.deepEqual(at24.artAfter, artBefore);

    await page.close();
  });

  await test('edit-mode overlay uses Lens accent, contrast, and scale without altering document art', async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(AUTHORED_PAGE);
    const theme = sanitizePickerTheme({ accent: '#16a34a', onAccent: '#111111', scale: 24 / 17 });
    const edit = { on: true, ops: [], select: { serial: 1, selector: '#hero' }, marks: [{ n: 1, selector: '#hero' }], hot: null };
    const code = `${mockupEditEngine.toString()};\n(${mockupPicker.toString()})("n:", false, [], undefined, [], ${JSON.stringify(edit)}, ${JSON.stringify(theme)});`;
    await page.addScriptTag({ content: code });

    const measured = await page.evaluate(() => {
      const box = [...document.documentElement.children].find(
        (el) => el.tagName === 'DIV' && el.getAttribute('aria-hidden') === 'true',
      );
      const [label, badge] = [...box.querySelectorAll('span')];
      return {
        borderColor: getComputedStyle(box).borderTopColor,
        labelBg: getComputedStyle(label).backgroundColor,
        labelColor: getComputedStyle(label).color,
        labelFont: parseFloat(getComputedStyle(label).fontSize),
        badgeBorder: getComputedStyle(badge).borderTopColor,
        h1Color: getComputedStyle(document.getElementById('hero')).color,
      };
    });

    assert.equal(measured.borderColor, 'rgb(22, 163, 74)');
    assert.equal(measured.labelBg, 'rgb(22, 163, 74)');
    assert.equal(measured.labelColor, 'rgb(17, 17, 17)');
    assert.ok(measured.labelFont > 14, `expected 24px-scaled edit label font, got ${measured.labelFont}`);
    assert.equal(measured.badgeBorder, 'rgb(22, 163, 74)');
    assert.equal(measured.h1Color, 'rgb(236, 72, 153)');

    await page.close();
  });
} finally {
  await browser.close();
}
