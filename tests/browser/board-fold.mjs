// Chromium check of the Board view's folded finished columns: the real
// KanbanBoard bundled with the app's shipped CSS (fixtures/board-fold). No
// application, backend or network: the bundle is served from memory.
//
// At 650 px and 1400 px:
// - Done and Cancelled (cards in them) start as strips as narrow as the empty
//   Blocked strip, name written vertically, count and fold control inside;
// - Todo and In Progress are open as before;
// - a real click on "Unfold Done" opens it (its cards show, it is wider);
//   after a reload it is still open, and Cancelled is still folded;
// - another board (another scope) starts with Done folded;
// - a real pointer drag of a card onto the folded Cancelled strip moves it
//   there, and Cancelled is folded again afterwards;
// - the page never scrolls sideways.
//
// Run: timeout 300s node tests/browser/board-fold.mjs
// BOARD_FOLD_SHOTS=<dir> also saves screenshots there.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/board-fold");
const out = await mkdtemp(join(tmpdir(), "lens-board-fold-"));
const shots = process.env.BOARD_FOLD_SHOTS || null;
const ORIGIN = "http://fixture.invalid";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".json": "application/json" };

const failures = [];
let cases = 0;
const check = (label, fn) => {
  cases += 1;
  try {
    fn();
  } catch (error) {
    failures.push(`${label}: ${error.message.split("\n")[0]}`);
  }
};

try {
  await build({
    configFile: false,
    root: fixture,
    base: "./",
    logLevel: "error",
    plugins: [react()],
    resolve: { alias: { "@": join(root, "src") } },
    define: { __LENS_VERSION__: JSON.stringify("fixture") },
    build: { outDir: out, emptyOutDir: true, minify: false, reportCompressedSize: false, chunkSizeWarningLimit: 1e9 },
  });
  if (shots) await mkdir(shots, { recursive: true });

  const browser = await chromium.launch({ headless: true, timeout: 20_000 });
  try {
    for (const width of [650, 1400]) {
      // One context per width: its localStorage is the "restart" survivor.
      const context = await browser.newContext({ viewport: { width, height: 700 } });
      const page = await context.newPage();
      page.setDefaultTimeout(8_000);
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== ORIGIN) return route.abort();
        try {
          const body = await readFile(join(out, decodeURIComponent(url.pathname)));
          return route.fulfill({ status: 200, body, contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream" });
        } catch {
          return route.fulfill({ status: 404, body: "" });
        }
      });
      const open = async (scope = "p1") => {
        await page.goto(`${ORIGIN}/index.html?scope=${scope}`);
        await page.getByRole("heading", { name: "Done", level: 2 }).waitFor({ state: "attached" });
        await page.waitForTimeout(200);
      };
      const columns = () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll(".lens-board-column")].map((section) => {
        const box = section.getBoundingClientRect();
        const title = section.querySelector("h2");
        const cards = [...section.querySelectorAll(".lens-board-kanban-card")].filter((card) => card.getBoundingClientRect().width > 0).length;
        const fold = section.querySelector(".lens-board-kanban-col-fold");
        const foldBox = fold?.getBoundingClientRect();
        return [title?.textContent ?? section.dataset.column, {
          collapsed: section.dataset.collapsed === "true",
          width: Math.round(box.width),
          vertical: title ? getComputedStyle(title).writingMode === "vertical-rl" : false,
          cards,
          count: section.querySelector(".lens-board-kanban-col-count")?.textContent ?? null,
          foldInside: foldBox ? foldBox.width > 0 && foldBox.left >= box.left - 0.5 && foldBox.right <= box.right + 0.5 : null,
          expanded: fold?.getAttribute("aria-expanded") ?? null,
        }];
      })));
      const sideways = () => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);

      await open();
      let seen = await columns();
      if (shots) await page.screenshot({ path: join(shots, `chromium-${width}-first-open.png`) });
      check(`${width}px: Done and Cancelled start as strips like Blocked ${JSON.stringify({ d: seen.Done, c: seen.Cancelled, b: seen.Blocked })}`, () => {
        for (const name of ["Done", "Cancelled"]) {
          assert.equal(seen[name].collapsed, true);
          assert.equal(seen[name].width, seen.Blocked.width);
          assert.equal(seen[name].vertical, true);
          assert.equal(seen[name].cards, 0);
          assert.equal(seen[name].foldInside, true);
          assert.equal(seen[name].expanded, "false");
        }
        assert.equal(seen.Done.count, "5");
        assert.equal(seen.Cancelled.count, "2");
        assert.equal(seen.Blocked.collapsed, true);
        assert.equal(seen.Blocked.expanded, null);
      });
      check(`${width}px: Todo and In Progress are open`, () => {
        assert.equal(seen.Todo.collapsed, false);
        assert.equal(seen["In Progress"].collapsed, false);
        assert.ok(seen.Todo.width > seen.Blocked.width * 3);
      });
      const foldedOverflow = await sideways();
      check(`${width}px: the page does not scroll sideways (folded)`, () => assert.equal(foldedOverflow, false));

      let clicked = true;
      try {
        await page.getByRole("button", { name: "Unfold Done" }).click({ timeout: 3_000 });
      } catch {
        clicked = false;
      }
      await page.waitForTimeout(150);
      seen = await columns();
      if (shots) await page.screenshot({ path: join(shots, `chromium-${width}-done-opened.png`) });
      check(`${width}px: a real click on Unfold Done opens it ${JSON.stringify(seen.Done)}`, () => {
        assert.ok(clicked);
        assert.equal(seen.Done.collapsed, false);
        assert.ok(seen.Done.width > seen.Blocked.width * 3);
        assert.ok(seen.Done.cards >= 1);
        assert.equal(seen.Done.expanded, "true");
      });

      await open();
      seen = await columns();
      check(`${width}px: after a reload Done is still open and Cancelled folded`, () => {
        assert.equal(seen.Done.collapsed, false);
        assert.equal(seen.Cancelled.collapsed, true);
      });

      await open("p2");
      seen = await columns();
      check(`${width}px: another board starts with Done folded`, () => assert.equal(seen.Done.collapsed, true));
      await open();
      // Fold Done again (a real click), so Cancelled is on the first page at 650 px.
      await page.getByRole("button", { name: "Fold Done" }).click({ timeout: 3_000 }).catch(() => undefined);
      await page.waitForTimeout(150);
      seen = await columns();
      check(`${width}px: a real click on Fold Done folds it again`, () => assert.equal(seen.Done.collapsed, true));

      // A real pointer drag onto the folded Cancelled strip.
      let dragged = true;
      try {
        await page.evaluate(() => { window.__moved = undefined; });
        const from = await page.locator(".lens-project-action-card-head", { hasText: "Wire it" }).boundingBox();
        const to = await page.locator(".lens-board-column", { has: page.locator("h2", { hasText: "Cancelled" }) }).boundingBox();
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
        await page.mouse.down();
        await page.mouse.move(to.x + to.width / 2, to.y + 60, { steps: 12 });
        await page.waitForTimeout(120);
        await page.mouse.move(to.x + to.width / 2 + 1, to.y + 61);
        await page.mouse.up();
      } catch {
        dragged = false;
      }
      await page.waitForTimeout(200);
      const moved = await page.evaluate(() => window.__moved ?? null);
      seen = await columns();
      check(`${width}px: a drag onto the folded Cancelled strip moves the card ${JSON.stringify(moved)}`, () => {
        assert.ok(dragged);
        assert.deepEqual(moved, { id: "t1", status: "cancelled" });
        assert.equal(seen.Cancelled.collapsed, true);
        assert.equal(seen.Cancelled.count, "3");
      });
      const overflow = await sideways();
      check(`${width}px: the page does not scroll sideways`, () => assert.equal(overflow, false));
      await context.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await rm(out, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`FAIL ${fileURLToPath(import.meta.url)}: ${failures.length} of ${cases} cases`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`PASS ${fileURLToPath(import.meta.url)}: ${cases} Chromium board fold cases`);
}
