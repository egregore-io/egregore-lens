// Chromium geometry and input check for table-row comments in the Files
// reader: the real FileCommentMarks + SourceMappedMarkdown, bundled with the
// app's shipped CSS (fixtures/file-comment-rows), in a 450 px reader. No
// application, backend or network: the bundle is served from memory.
//
// It checks, also with a wide table scrolled sideways inside its own
// container: the document never scrolls sideways; no comment control covers
// a table cell or another control (also a quote holding only a table and a
// table with no body rows); a real mouse text selection across two rows
// offers its Comment button inside the reader, without sideways scrolling,
// and opens those rows; a control stays visible while the pointer moves from
// its row (or table) onto it, and a real click opens it; the keyboard reaches
// a row's control, Enter opens that row and Shift+Enter on another row
// extends to it.
//
// Run: timeout 300s node tests/browser/file-comment-rows.mjs
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/file-comment-rows");
const out = await mkdtemp(join(tmpdir(), "lens-file-comment-rows-"));
const ORIGIN = "http://fixture.invalid";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".json": "application/json" };

const failures = [];
const check = (label, fn) => {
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
    const page = await browser.newPage({ viewport: { width: 700, height: 800 } });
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
    await page.getByRole("button", { name: "Comment on this row (L5)" }).waitFor({ state: "attached" });
    await page.waitForTimeout(300);

    const control = (name) => page.getByRole("button", { name, exact: true });
    const box = async (locator) => {
      const found = await locator.boundingBox();
      assert.ok(found, "has a box");
      return found;
    };

    // Every gutter control against every visible table cell and every other control.
    const overlaps = () => page.evaluate(() => {
      const intersect = (a, b) => {
        const left = Math.max(a.left, b.left);
        const right = Math.min(a.right, b.right);
        const top = Math.max(a.top, b.top);
        const bottom = Math.min(a.bottom, b.bottom);
        return right - left > 0.5 && bottom - top > 0.5;
      };
      const clip = (rect, element) => {
        let out = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
        for (let node = element.parentElement; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.overflowX !== "visible" || style.overflowY !== "visible") {
            const r = node.getBoundingClientRect();
            out = { left: Math.max(out.left, r.left), right: Math.min(out.right, r.right),
              top: Math.max(out.top, r.top), bottom: Math.min(out.bottom, r.bottom) };
          }
        }
        return out;
      };
      const controls = [...document.querySelectorAll(".lens-file-comments-gutter button")];
      const cells = [...document.querySelectorAll(".lens-file-comments-content td, .lens-file-comments-content th")];
      const found = [];
      for (const button of controls) {
        const own = button.getBoundingClientRect();
        for (const cell of cells) {
          const visible = clip(cell.getBoundingClientRect(), cell);
          if (visible.right > visible.left && intersect(own, visible)) {
            found.push(`${button.getAttribute("aria-label")} covers cell "${cell.textContent}"`);
            break;
          }
        }
        for (const other of controls) {
          if (other !== button && intersect(own, other.getBoundingClientRect())) {
            found.push(`${button.getAttribute("aria-label")} overlaps ${other.getAttribute("aria-label")}`);
          }
        }
      }
      return found;
    });
    const sideways = () => page.evaluate(() => {
      const reader = document.querySelector(".lens-file-comments-scroll");
      const table = document.querySelector('[data-source-row="5"]').closest("table").parentElement;
      return {
        reader: reader.scrollWidth - reader.clientWidth,
        table: table.scrollWidth - table.clientWidth,
        tableScrolls: getComputedStyle(table).overflowX,
      };
    });
    const clipped = async (name) => {
      const button = await box(control(name));
      const reader = await box(page.locator(".lens-file-comments-scroll"));
      return button.x < reader.x || button.x + button.width > reader.x + reader.width;
    };

    const before = await sideways();
    check("the wide table scrolls inside its own container", () => {
      assert.ok(before.table > 0, `table overflow ${before.table}px`);
      assert.notEqual(before.tableScrolls, "visible");
    });
    check("the document does not scroll sideways", () => assert.ok(before.reader <= 1, `reader overflow ${before.reader}px`));
    const first = await overlaps();
    check("no control covers a cell or another control", () => assert.deepEqual(first, [], first.join("; ")));
    const clippedRows = [];
    for (const name of ["Comment on this header row (L3)", "Comment on this row (L5)", "Comment on this row (L7)"]) {
      if (await clipped(name)) clippedRows.push(name);
    }
    check("row controls are inside the reader at 450 px", () => assert.deepEqual(clippedRows, []));

    // Scroll the wide table to its far end: the controls stay in the gutter, beside their rows.
    const rowTop = (await box(control("Comment on this row (L6)"))).y;
    await page.evaluate(() => {
      const table = document.querySelector('[data-source-row="5"]').closest("table").parentElement;
      table.scrollLeft = table.scrollWidth;
    });
    await page.waitForTimeout(100);
    const scrolled = await overlaps();
    check("scrolled sideways, no control covers a cell", () => assert.deepEqual(scrolled, [], scrolled.join("; ")));
    const afterTop = (await box(control("Comment on this row (L6)"))).y;
    check("scrolled sideways, the row's control stays beside its row", () => assert.ok(Math.abs(afterTop - rowTop) < 1));

    // Pointer: from a row onto its control, then from the last row onto the table's own control.
    const cellCenter = async (line, column = 0) => {
      const cell = page.locator(`[data-source-row="${line}"] > *`).nth(column);
      // In the middle of the reader, so the row and its controls are on screen.
      await cell.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await page.waitForTimeout(100);
      const found = await box(cell);
      return { x: found.x + found.width / 2, y: found.y + found.height / 2 };
    };
    const visibleAlong = async (from, name) => {
      const target = await box(control(name));
      const viewport = page.viewportSize();
      const to = { x: target.x + target.width / 2, y: target.y + target.height / 2 };
      if (target.y < 0 || target.y + target.height > viewport.height) return { hidden: [`${name} is off screen`], to };
      await page.mouse.move(from.x, from.y);
      await page.waitForTimeout(200);
      const hidden = [];
      const steps = 12;
      for (let step = 1; step <= steps; step += 1) {
        await page.mouse.move(from.x + ((to.x - from.x) * step) / steps, from.y + ((to.y - from.y) * step) / steps);
        await page.waitForTimeout(160);
        const seen = await control(name).evaluate((element, point) => {
          const under = document.elementFromPoint(point.x, point.y);
          return {
            opacity: Number(getComputedStyle(element).opacity),
            visible: element.getAttribute("data-visible"),
            under: under?.closest("button")?.getAttribute("aria-label") ?? under?.tagName ?? "nothing",
          };
        }, { x: from.x + ((to.x - from.x) * step) / steps, y: from.y + ((to.y - from.y) * step) / steps });
        if (seen.opacity < 0.9) {
          hidden.push(`step ${step}: opacity ${seen.opacity}, data-visible ${seen.visible}, pointer on ${seen.under}`);
        }
      }
      return { hidden, to };
    };

    await page.evaluate(() => {
      const table = document.querySelector('[data-source-row="5"]').closest("table").parentElement;
      table.scrollLeft = 0;
    });

    // A real text selection with the mouse across two rows of the wide table:
    // its Comment button stays inside the reader and the reader never scrolls sideways.
    const from = await cellCenter(5, 0);
    const to = await cellCenter(6, 1);
    await page.mouse.move(from.x - 8, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(150);
    const selectedRows = control("Comment on the selected rows");
    const offered = await selectedRows.count();
    check("a cross-row text selection offers Comment on the selected rows", () => assert.equal(offered, 1));
    if (offered) {
      const button = await box(selectedRows);
      const reader = await box(page.locator(".lens-file-comments-scroll"));
      check("the selection's Comment button is inside the reader", () => assert.ok(
        button.x >= reader.x - 0.5 && button.x + button.width <= reader.x + reader.width + 0.5,
        `button ${button.x}–${button.x + button.width} in reader ${reader.x}–${reader.x + reader.width}`,
      ));
      const overflow = await sideways();
      check("a cross-row selection does not make the reader scroll sideways", () => assert.ok(
        overflow.reader <= 1, `reader overflow ${overflow.reader}px`));
      await selectedRows.click();
      const chosen = await page.evaluate(() => window.__focus?.placement ?? null);
      check("Comment on the selected rows opens those rows", () => assert.deepEqual(
        chosen && [chosen.startLine, chosen.endLine], [5, 6]));
    }

    const toRow = await visibleAlong(await cellCenter(6, 1), "Comment on this row (L6)");
    check("a row's control stays visible while the pointer moves onto it", () => assert.deepEqual(toRow.hidden, [], toRow.hidden.join("; ")));
    await page.mouse.click(toRow.to.x, toRow.to.y);
    const rowFocus = await page.evaluate(() => window.__focus?.placement ?? null);
    check("a real click on a row's control opens that row", () => assert.deepEqual(
      rowFocus && [rowFocus.startLine, rowFocus.endLine], [6, 6]));

    const toTable = await visibleAlong(await cellCenter(14, 1), "Comment on this table (L11–14)");
    check("the table's own control stays visible while the pointer moves onto it", () => assert.deepEqual(toTable.hidden, [], toTable.hidden.join("; ")));
    await page.mouse.click(toTable.to.x, toTable.to.y);
    const tableFocus = await page.evaluate(() => window.__focus?.placement ?? null);
    check("a real click on the table's control opens the whole table", () => assert.deepEqual(
      tableFocus && [tableFocus.startLine, tableFocus.endLine], [11, 14]));

    // Keyboard: Tab to a row's control (shown while focused), Enter; Shift+Enter on a later row extends.
    await page.mouse.move(5, 790);
    await page.locator("#start").focus();
    const tabTo = async (name) => {
      for (let press = 0; press < 80; press += 1) {
        await page.keyboard.press("Tab");
        if (await control(name).evaluate((element) => element === document.activeElement)) return true;
      }
      return false;
    };
    const reached = await tabTo("Comment on this row (L5)");
    check("the keyboard reaches a row's control", () => assert.ok(reached));
    if (reached) {
      await page.waitForTimeout(200);
      const shown = await control("Comment on this row (L5)").evaluate((element) => Number(getComputedStyle(element).opacity));
      check("a focused row's control is shown", () => assert.ok(shown > 0.9, `opacity ${shown}`));
      await page.keyboard.press("Enter");
      const opened = await page.evaluate(() => window.__focus?.placement ?? null);
      check("Enter on a row's control opens that row", () => assert.deepEqual(opened && [opened.startLine, opened.endLine], [5, 5]));
      const next = await tabTo("Comment on this row (L7)");
      check("the keyboard reaches the next row's control", () => assert.ok(next));
      await page.keyboard.press("Shift+Enter");
      const range = await page.evaluate(() => window.__focus?.placement ?? null);
      check("Shift+Enter on another row extends to it", () => assert.deepEqual(range && [range.startLine, range.endLine], [5, 7]));
    }
  } finally {
    await browser.close();
  }
} finally {
  await rm(out, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`file comment rows: ${failures.length} failed\n- ${[...new Set(failures)].join("\n- ")}`);
  process.exit(1);
}
console.log("file comment rows: geometry, pointer and keyboard checks passed");
