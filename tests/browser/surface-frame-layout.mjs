// Chromium layout checks for the surface frame (docs/contracts/surface-frame.md).
// Builds tests/browser/surface-frame-harness (the REAL frame, row, action list
// and the four adopters' REAL header declarations) and checks each adopted
// surface in each placement at 360, 420, 630 and 1400 px:
//   one row of at most 40 px; nothing overflows, clips or overlaps; the title
//   keeps room; the general controls are the v23 corner capsule: folded into
//   three dots at rest, opened by the pointer at the corner (not the rest of
//   the header), keyboard focus inside it or its open menu (always open on a
//   popped-out surface and on touch; row icons folded into ⋯ at 440 and below);
//   no general controls in a window; folded items listed in ⋯; menus on screen.
// Run: timeout 300s node tests/browser/surface-frame-layout.mjs [screenshot-dir]
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, preview } from "vite";
import { chromium } from "playwright";

const root = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const harness = join(root, "tests/browser/surface-frame-harness");
const outDir = mkdtempSync(join(tmpdir(), "surface-frame-harness-"));
const shots = process.argv[2] ? resolve(process.argv[2]) : null;
if (shots) mkdirSync(shots, { recursive: true });

await build({
  configFile: false,
  root: harness,
  base: "./",
  logLevel: "error",
  define: { __LENS_VERSION__: JSON.stringify(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? "dev") },
  resolve: {
    alias: {
      "@": join(root, "src"),
      "@lens/plugin": join(root, "src/plugin/index.ts"),
    },
  },
  build: { outDir, emptyOutDir: true, minify: false, chunkSizeWarningLimit: 100_000 },
});

// Module scripts do not load from file://: serve the build on loopback.
const server = await preview({
  configFile: false,
  root: harness,
  logLevel: "error",
  build: { outDir },
  preview: { host: "127.0.0.1", port: 0, strictPort: false },
});
const baseUrl = server.resolvedUrls.local[0];

const WIDTHS = [360, 420, 630, 1400];
const failures = [];
const check = async (name, fn) => {
  try {
    await fn();
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
  }
};

const browser = await chromium.launch({ headless: true, timeout: 20_000 });
try {
  for (const width of WIDTHS) {
    const page = await browser.newPage({ viewport: { width: width + 40, height: 900 } });
    page.setDefaultTimeout(8_000);
    page.on("pageerror", (error) => failures.push(`${width}px page error: ${error.message}`));
    await page.goto(`${baseUrl}index.html?width=${width}`);
    await page.waitForSelector("[data-surface-frame-row]");
    await page.mouse.move(width + 30, 5);
    await page.waitForTimeout(300);
    const cases = await page.$$eval(".harness-case", (nodes) => nodes.map((node) => node.dataset.case));
    assert.equal(cases.length, 20, "4 surfaces x 5 placements");

    const geometry = await page.evaluate(() =>
      [...document.querySelectorAll(".harness-case")].map((box) => {
        const row = box.querySelector("[data-surface-frame-row]");
        const rect = (el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const zones = [...row.children].filter((el) => !el.classList.contains("lens-surface-frame-spacer")).map((el) => ({
          cls: el.className, ...rect(el),
        }));
        const general = row.querySelector("[data-frame-general]");
        const items = [...row.querySelectorAll("[data-frame-item]")].map((el) => ({ id: el.dataset.frameItem, ...rect(el) }));
        return {
          name: box.dataset.case,
          box: rect(box),
          row: { ...rect(row), scroll: row.scrollWidth, client: row.clientWidth },
          zones,
          items,
          title: rect(row.querySelector("[data-frame-title]") ?? row),
          generalOpacity: general ? Number(getComputedStyle(general).opacity) : null,
          generalWidth: general ? general.getBoundingClientRect().width : null,
          generalButtonOpacity: general && general.querySelector("button")
            ? Number(getComputedStyle(general.querySelector("button")).opacity)
            : null,
          generalButtons: general ? [...general.querySelectorAll("button")].map((b) => b.dataset.frameAction) : [],
          fold: Number(row.dataset.foldLevel),
        };
      }),
    );

    for (const g of geometry) {
      const tag = `${width}px ${g.name}`;
      await check(`${tag}: one row of at most 40 px`, () => assert.ok(g.row.height <= 40, `height ${g.row.height}`));
      await check(`${tag}: nothing overflows the row`, () => assert.ok(g.row.scroll <= g.row.client + 1, `${g.row.scroll} > ${g.row.client}`));
      await check(`${tag}: the row stays inside its surface`, () => {
        assert.ok(g.row.left >= g.box.left - 0.5 && g.row.right <= g.box.right + 0.5, JSON.stringify([g.row, g.box]));
      });
      await check(`${tag}: zones do not overlap`, () => {
        const sorted = [...g.zones].sort((a, b) => a.left - b.left);
        for (let i = 1; i < sorted.length; i += 1) {
          assert.ok(sorted[i].left >= sorted[i - 1].right - 0.5, `${sorted[i - 1].cls} overlaps ${sorted[i].cls}`);
        }
      });
      await check(`${tag}: items are not clipped by the row`, () => {
        for (const item of g.items) {
          assert.ok(item.right <= g.row.right + 0.5 && item.left >= g.row.left - 0.5, `${item.id} outside the row`);
          assert.ok(item.width > 0, `${item.id} squeezed to nothing`);
        }
      });
      await check(`${tag}: the title keeps room`, () => assert.ok(g.title.width >= 24, `title ${g.title.width}px`));
      const placement = g.name.split("-")[1];
      if (placement === "window") {
        await check(`${tag}: no general controls in a window`, () => assert.deepEqual(g.generalButtons, []));
      } else if (placement === "overlay") {
        await check(`${tag}: a popped-out surface shows only close, always`, () => {
          assert.deepEqual(g.generalButtons, ["close"]);
          assert.equal(g.generalOpacity, 1);
          assert.equal(g.generalButtonOpacity, 1);
        });
      } else if (g.fold >= 2) {
        await check(`${tag}: at 440 and below the row icons fold into ⋯, folded at rest`, () => {
          assert.deepEqual(g.generalButtons, ["more"]);
          assert.ok(g.generalWidth <= 22.5, `capsule ${g.generalWidth}px at rest`);
          assert.equal(g.generalButtonOpacity, 0);
        });
      } else {
        await check(`${tag}: the corner shows three dots at rest`, () => {
          assert.ok(g.generalWidth <= 22.5, `capsule ${g.generalWidth}px at rest`);
          assert.equal(g.generalButtonOpacity, 0);
          assert.ok(g.generalOpacity > 0 && g.generalOpacity < 1, `dots opacity ${g.generalOpacity}`);
        });
        await check(`${tag}: the capsule keeps the v23 order`, () => {
          // v23 capsule order: split right, expand, pop out, ⋯, close (unavailable ones left out).
          const order = ["split-right", "expand", "pop-out", "more", "close"];
          assert.deepEqual(g.generalButtons, [...g.generalButtons].sort((x, y) => order.indexOf(x) - order.indexOf(y)));
          for (const id of ["expand", "more"]) assert.ok(g.generalButtons.includes(id), `${id} in the capsule`);
        });
      }
    }

    // Main seats its row in the app header, outside the pane. Other rows
    // are children of their frame. Body hover must stay quiet in both.
    for (const name of ["lane-main", "lane-split", "ticket-rail"]) {
      const box = page.locator(`[data-case="${name}"]`);
      const row = box.locator("[data-surface-frame-row]");
      const body = box.locator(".harness-body");
      const more = row.locator('[data-frame-action="more"]');
      const corner = row.locator("[data-frame-general]");
      // Open = the capsule has grown out of the dots and its icons are shown.
      const isOpen = () => corner.evaluate((el) => {
        const button = el.querySelector("button");
        return el.getBoundingClientRect().width > 22.5 && Number(getComputedStyle(button).opacity) === 1;
      });
      const SETTLE = 650; // the morph is 420 ms plus the last icon's 200 ms delay
      if (name === "lane-main") {
        assert.equal(await row.getAttribute("data-seat"), "header");
        assert.equal(await row.evaluate(el => !!el.closest("[data-surface-frame]")), false);
      }
      await check(`${width}px ${name}: hovering the body keeps the capsule folded`, async () => {
        await body.click();
        await body.hover();
        await page.waitForTimeout(SETTLE);
        assert.equal(await isOpen(), false);
      });
      await check(`${width}px ${name}: hovering the header away from the corner keeps it folded`, async () => {
        const title = row.locator("[data-frame-identity]");
        await title.hover();
        await page.waitForTimeout(SETTLE);
        assert.equal(await isOpen(), false);
      });
      await check(`${width}px ${name}: the pointer at the corner opens the capsule`, async () => {
        await corner.hover();
        await page.waitForTimeout(SETTLE);
        assert.equal(await isOpen(), true);
        await page.mouse.move(width + 30, 5);
        await page.waitForTimeout(SETTLE);
        assert.equal(await isOpen(), false, "it folds back when the pointer leaves");
      });
      await check(`${width}px ${name}: keyboard focus inside the corner opens the capsule`, async () => {
        await page.mouse.move(width + 30, 5);
        await row.evaluate(el => { el.tabIndex = -1; el.focus(); });
        for (let i = 0; i < 12; i += 1) {
          if (await corner.evaluate(el => el.contains(document.activeElement))) break;
          await page.keyboard.press("Tab");
        }
        assert.ok(await corner.evaluate(el => el.contains(document.activeElement) && document.activeElement.matches(":focus-visible")),
          "Tab reaches the corner controls");
        await page.waitForTimeout(SETTLE);
        assert.equal(await isOpen(), true);
      });
      await check(`${width}px ${name}: open More keeps the capsule open after leaving the corner`, async () => {
        await corner.hover();
        await page.waitForTimeout(SETTLE);
        await more.click();
        const menu = page.locator('[data-surface-frame-menu="more"]');
        await menu.waitFor();
        await page.mouse.move(width + 30, 5);
        await page.waitForTimeout(250);
        assert.ok(await menu.isVisible());
        assert.equal(await row.evaluate(el => el.matches(":hover")), false);
        assert.equal(await isOpen(), true);
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "hidden" });
      });
    }

    if (width === 360) {
      const touch = await browser.newPage({ hasTouch: true, viewport: { width, height: 900 } });
      try {
        await touch.goto(`${baseUrl}index.html?width=${width}`);
        const general = touch.locator('[data-case="ticket-rail"] [data-frame-general]');
        await check("360px: touch sees the capsule open at rest", async () => {
          assert.equal(await general.evaluate((el) => Number(getComputedStyle(el).opacity)), 1);
          assert.equal(await general.evaluate((el) => Number(getComputedStyle(el.querySelector("button")).opacity)), 1);
        });
      } finally {
        await touch.close();
      }
    }

    // Folded items are listed first in ⋯ (360: the lane's harness and interrupt).
    if (width === 360) {
      await check("360px: the lane's folded items sit at the top of ⋯", async () => {
        const row = '[data-case="lane-rail"] [data-surface-frame-row]';
        const shownIds = await page.$$eval(`${row} [data-frame-item]`, (els) => els.map((el) => el.dataset.frameItem));
        assert.ok(!shownIds.includes("harness") && !shownIds.includes("interrupt"), shownIds.join(","));
        await page.hover(`${row} [data-frame-general]`);
        await page.waitForTimeout(650);
        await page.click(`${row} [data-frame-action="more"]`);
        const menu = await page.waitForSelector('[data-surface-frame-menu="more"]');
        const text = await menu.textContent();
        assert.match(text, /Interrupt trisha/);
        const box = await menu.boundingBox();
        assert.ok(box.x >= 0 && box.x + box.width <= width + 40 + 0.5, "menu on screen");
        await page.keyboard.press("Escape");
      });
    }

    // A rail menu opens on screen with every key.
    await check(`${width}px: the ⋯ menu opens on screen`, async () => {
      const row = '[data-case="ticket-rail"] [data-surface-frame-row]';
      await page.hover(`${row} [data-frame-general]`);
      await page.waitForTimeout(650);
      await page.click(`${row} [data-frame-action="more"]`);
      const menu = await page.waitForSelector('[data-surface-frame-menu="more"]');
      const box = await menu.boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width + 40 + 0.5, `menu x ${box.x}..${box.x + box.width}`);
      await page.mouse.move(width + 30, 5);
      await page.waitForTimeout(250);
      assert.equal(await page.$eval(`${row} [data-frame-general]`, (el) => Number(getComputedStyle(el).opacity)), 1);
      const text = await menu.textContent();
      assert.doesNotMatch(text, /dock/i);
      await page.keyboard.press("Escape");
    });

    if (shots) {
      await page.mouse.move(width + 30, 5);
      await page.waitForTimeout(250);
      await page.screenshot({ path: join(shots, `harness-${width}.png`), fullPage: true });
      for (const name of cases) {
        const handle = await page.$(`[data-case="${name}"]`);
        await handle.screenshot({ path: join(shots, `case-${width}-${name}.png`) });
      }
      await page.hover('[data-case="lane-split"] [data-surface-frame-row]');
      await page.waitForTimeout(250);
      await page.locator('[data-case="lane-split"]').screenshot({ path: join(shots, `harness-${width}-hover-lane-split.png`) });
    }
    await page.close();
  }
} finally {
  await browser.close();
  await new Promise((done) => server.httpServer.close(done));
}

if (failures.length) {
  console.error(`${failures.length} layout check(s) failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`surface frame layout: 20 cases x ${WIDTHS.length} widths passed`);
