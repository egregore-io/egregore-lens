// Chromium geometry and drag check for a project board's columns: the real
// BoardColumnsViewport, card drag and Add column control, bundled with the
// app's shipped CSS (fixtures/board-columns). No application, backend or
// network: the bundle is served from memory.
//
// At about 650 px and wide (board successor 7, the live check in the earlier design):
// - the Add column control is fully inside the board's visible area, and a
//   real click on it opens the form;
// - the open form, its name field, its kinds and its Add button are fully
//   visible, the field no wider than the form, and a real click on Add
//   submits it;
// - a real pointer drag of a card onto an EMPTY column (a strip, the custom
//   one at the end included) moves it there.
//
// Run: timeout 300s node tests/browser/board-columns.mjs
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/board-columns");
const out = await mkdtemp(join(tmpdir(), "lens-board-columns-"));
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

  const browser = await chromium.launch({ headless: true, timeout: 20_000 });
  try {
    // 480: two occupied columns no longer fit one page, so a drop splits the board into pages.
    for (const width of [480, 650, 1600]) {
      const page = await browser.newPage({ viewport: { width, height: 700 } });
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
      await page.goto(`${ORIGIN}/index.html`);
      await page.getByRole("button", { name: "Add column", exact: true }).waitFor({ state: "attached" });
      await page.waitForTimeout(200);

      // Whether `selector`'s box is fully visible: inside the window and
      // inside every scrolling or clipping box around it (no scrolling first).
      const visible = (selector) => page.evaluate((query) => {
        const node = document.querySelector(query);
        if (!node) return { ok: false, why: "missing" };
        const box = node.getBoundingClientRect();
        let view = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
        for (let parent = node.parentElement; parent; parent = parent.parentElement) {
          const style = getComputedStyle(parent);
          if (/(auto|scroll|hidden|clip)/.test(style.overflowX + style.overflowY)) {
            const clip = parent.getBoundingClientRect();
            view = {
              left: Math.max(view.left, clip.left), top: Math.max(view.top, clip.top),
              right: Math.min(view.right, clip.right), bottom: Math.min(view.bottom, clip.bottom),
            };
          }
        }
        const ok = box.width > 0 && box.left >= view.left - 0.5 && box.right <= view.right + 0.5
          && box.top >= view.top - 0.5 && box.bottom <= view.bottom + 0.5;
        return { ok, box: [box.left, box.right].map(Math.round), view: [view.left, view.right].map(Math.round) };
      }, selector);

      const button = await visible(".lens-board-column-add-button");
      check(`${width}px: Add column is inside the board's visible area ${JSON.stringify(button)}`, () => assert.ok(button.ok));
      // The document never scrolls sideways.
      const pageOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      check(`${width}px: the page does not scroll sideways`, () => assert.equal(pageOverflow, false));

      // A real pointer click (Playwright refuses one on a control it cannot reach).
      let opened = true;
      try {
        await page.getByRole("button", { name: "Add column", exact: true }).click({ timeout: 3_000 });
      } catch {
        opened = false;
      }
      check(`${width}px: a real click on Add column opens the form`, () => assert.ok(opened));
      if (!opened) {
        // Open it anyway so the form itself is measured too.
        await page.evaluate(() => document.querySelector(".lens-board-column-add-button")?.click());
      }
      await page.getByRole("textbox", { name: "Column name" }).waitFor({ state: "attached" });
      for (const [what, selector] of [
        ["the open form", ".lens-board-column-add-form"],
        ["its name field", ".lens-board-column-add-form input[aria-label='Column name']"],
        ["its kinds", ".lens-board-column-add-form .lens-board-column-kinds"],
        ["its Add button", ".lens-board-column-add-form button[type='submit']"],
      ]) {
        const seen = await visible(selector);
        check(`${width}px: ${what} is fully visible ${JSON.stringify(seen)}`, () => assert.ok(seen.ok));
      }
      const fits = await page.evaluate(() => {
        const form = document.querySelector(".lens-board-column-add-form").getBoundingClientRect();
        const field = document.querySelector(".lens-board-column-add-form input[aria-label='Column name']").getBoundingClientRect();
        return { form: Math.round(form.width), field: Math.round(field.width) };
      });
      check(`${width}px: the name field fits its form ${JSON.stringify(fits)}`, () => assert.ok(fits.field <= fits.form));
      await page.getByRole("textbox", { name: "Column name" }).fill("Blocked on design");
      let submitted = true;
      try {
        await page.getByRole("button", { name: "Add", exact: true }).click({ timeout: 3_000 });
      } catch {
        submitted = false;
      }
      const created = await page.evaluate(() => window.__created ?? null);
      check(`${width}px: a real click on Add submits ${JSON.stringify(created)}`, () => {
        assert.ok(submitted);
        assert.deepEqual(created, { name: "Blocked on design", kind: "active" });
      });

      // A real pointer drag onto empty columns: a built-in strip and the custom one at the end.
      // At 480 only the drop that splits the board: onto the empty end column, from the start.
      const drops = width === 480 ? [["Triage queue", "triage"]] : [["Todo", "todo"], ["Triage queue", "triage"]];
      for (const [label, status] of drops) {
        await page.evaluate(() => {
          window.__moved = undefined;
          window.__dragLog = [];
          if (!window.__dragLogged) {
            window.__dragLogged = true;
            for (const type of ["dragstart", "dragenter", "dragover", "dragleave", "drop", "dragend"]) {
              // Bubble listener on window: runs after React's, so it sees whether the drop was allowed.
              window.addEventListener(type, (event) => {
                const column = event.target instanceof Element ? event.target.closest(".lens-board-column") : null;
                const name = column?.querySelector("h2")?.textContent ?? "-";
                const last = window.__dragLog[window.__dragLog.length - 1];
                const entry = `${type}@${name}${event.defaultPrevented ? "+" : ""}`;
                if (last !== entry) window.__dragLog.push(entry);
              });
            }
          }
        });
        const target = page.locator(".lens-board-column", { has: page.locator("h2", { hasText: label }) });
        // A real pointer: press on the card, move in steps onto the column,
        // rest there a moment (the browser keeps offering the drop), release.
        let dragged = true;
        try {
          const from = await page.locator(".lens-project-action-card-head", { hasText: "Wire it" }).boundingBox();
          const to = await target.boundingBox();
          await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
          await page.mouse.down();
          await page.mouse.move(to.x + to.width / 2, to.y + 60, { steps: 12 });
          await page.waitForTimeout(120);
          await page.mouse.move(to.x + to.width / 2 + 1, to.y + 61);
          await page.mouse.up();
        } catch {
          dragged = false;
        }
        const moved = await page.evaluate(() => window.__moved ?? null);
        const log = await page.evaluate(() => window.__dragLog.join(" "));
        check(`${width}px: a drag onto the empty ${label} column moves the card there ${JSON.stringify(moved)} [${log}]`, () => {
          assert.ok(dragged);
          assert.deepEqual(moved, { id: "t1", status });
        });
        // The column it landed in stays in view (a drop must not send it to another page).
        await page.waitForTimeout(250);
        const landed = await page.evaluate(() => {
          const card = [...document.querySelectorAll(".lens-project-action-card-head")].find((node) => node.textContent === "Wire it");
          const lane = document.querySelector(".lens-board-columns-viewport");
          if (!card || !lane) return { ok: false, why: "missing" };
          const box = card.getBoundingClientRect();
          const view = lane.getBoundingClientRect();
          return { ok: box.width > 0 && box.left >= view.left - 0.5 && box.right <= view.right + 0.5, card: [box.left, box.right].map(Math.round), view: [view.left, view.right].map(Math.round) };
        });
        check(`${width}px: after the drop onto ${label} the card is in view ${JSON.stringify(landed)}`, () => assert.ok(landed.ok));
      }
      await page.close();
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
  console.log(`PASS ${fileURLToPath(import.meta.url)}: ${cases} Chromium board column cases`);
}
