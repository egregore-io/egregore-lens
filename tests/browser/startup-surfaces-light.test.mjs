// T-1726: verify PWA independent boot recovery surface follows system light &
// dark appearance (without requiring the JS module graph) and Android DayNight
// resources align with light & dark startup surfaces.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const readRepo = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const indexHtml = readRepo('index.html');
const logoSvg = readRepo('public/lens-mobile.svg');

test('Android shell resources define DayNight light & dark surfaces and wire lensAppearance sync', () => {
  const lightColors = readRepo('mobile/android/app/src/main/res/values/colors.xml');
  const darkColors = readRepo('mobile/android/app/src/main/res/values-night/colors.xml');
  const lightStyles = readRepo('mobile/android/app/src/main/res/values/styles.xml');
  const darkStyles = readRepo('mobile/android/app/src/main/res/values-night/styles.xml');
  const launchXml = readRepo('mobile/android/app/src/main/res/drawable/launch.xml');
  const entryXml = readRepo('mobile/android/app/src/main/res/layout/lens_entry.xml');
  const mainActivity = readRepo('mobile/android/app/src/main/java/io/egregorelabs/lens/phone/MainActivity.java');

  assert.match(lightColors, /lens_surface.*#f6f3ec/i);
  assert.match(darkColors, /lens_surface.*#101014/i);
  assert.match(lightStyles, /Theme\.AppCompat\.DayNight\.NoActionBar/);
  assert.match(lightStyles, /windowLightStatusBar">true</);
  assert.match(darkStyles, /windowLightStatusBar">false</);
  assert.match(launchXml, /@color\/lens_surface/);
  assert.doesNotMatch(entryXml, /@android:color\/black/);
  assert.match(entryXml, /@color\/lens_surface/);
  assert.match(mainActivity, /addWebMessageListener\(view, "lensAppearance"/);
  assert.match(mainActivity, /applySystemShellAppearance\(\)/);
});

const server = http.createServer((req, res) => {
  if (req.url === '/lens/' || req.url === '/lens/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(indexHtml);
    return;
  }
  if (req.url === '/lens/lens-mobile.svg') {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
    res.end(logoSvg);
    return;
  }
  // Simulate a completely unavailable JS module graph (independent recovery!)
  res.writeHead(503, { 'Content-Type': 'text/plain' });
  res.end('unavailable');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const browser = await chromium.launch({ headless: true });

try {
  for (const scheme of ['light', 'dark']) {
    await test(`PWA independent recovery boot surface matches system ${scheme} appearance`, async () => {
      const context = await browser.newContext({ colorScheme: scheme, viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${port}/lens/`, { waitUntil: 'domcontentloaded' });

      const metrics = await page.evaluate(() => {
        const boot = document.querySelector('[data-lens-boot]');
        const style = getComputedStyle(boot);
        const rgb = style.backgroundColor.match(/\d+/g)?.map(Number) ?? [0, 0, 0];
        const luma = 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
        const lightMeta = document.querySelector('meta[name="theme-color"][media*="light"]')?.getAttribute('content');
        const darkMeta = document.querySelector('meta[name="theme-color"][media*="dark"]')?.getAttribute('content');
        const reload = boot.querySelector('a');
        return {
          hidden: boot.hidden,
          colorScheme: style.colorScheme,
          bg: style.backgroundColor,
          luma,
          imgSrc: boot.querySelector('img')?.getAttribute('src'),
          reloadText: reload?.textContent,
          lightMeta,
          darkMeta,
        };
      });

      assert.equal(metrics.hidden, false, 'boot recovery surface must stay visible when entry.ts fails');
      assert.equal(metrics.reloadText, 'Reload Lens');
      assert.equal(metrics.imgSrc, './lens-mobile.svg');
      assert.equal(metrics.lightMeta, '#f6f3ec');
      assert.equal(metrics.darkMeta, '#000000');
      if (scheme === 'light') {
        assert.ok(metrics.luma > 180, `expected light Canvas surface in light mode, got ${metrics.bg} (luma=${metrics.luma})`);
      } else {
        assert.ok(metrics.luma < 60, `expected dark Canvas surface in dark mode, got ${metrics.bg} (luma=${metrics.luma})`);
      }

      await context.close();
    });
  }
} finally {
  await browser.close();
  server.close();
}
