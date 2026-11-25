// Real Chromium layout check for T-306 (Project Overview Activity Feed:
// Working now with Nexus-linked agents + Recent activity stream) at 360px, 630px, 1400px.
//
// Run: node tests/browser/project-activity-layout.mjs
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/project-activity");
const out = await mkdtemp(join(tmpdir(), "lens-project-activity-"));
const ORIGIN = "http://fixture.invalid";
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
};

const WIDTHS = [360, 630, 1400];
const failures = [];
let passed = 0;

function check(label, fn) {
  try {
    fn();
    passed += 1;
  } catch (err) {
    failures.push(`${label}: ${err.message.split("\n")[0]}`);
  }
}

try {
  await build({
    configFile: false,
    root: fixture,
    base: "./",
    logLevel: "error",
    plugins: [react()],
    resolve: { alias: { "@": join(root, "src") } },
    define: { __LENS_VERSION__: JSON.stringify("fixture") },
    build: {
      outDir: out,
      emptyOutDir: true,
      minify: false,
      reportCompressedSize: false,
      chunkSizeWarningLimit: 1e9,
    },
  });

  const browser = await chromium.launch({ headless: true, timeout: 20_000 });
  try {
    for (const width of WIDTHS) {
      const at = `${width}px`;
      const page = await browser.newPage({ viewport: { width, height: 1000 } });
      page.setDefaultTimeout(8_000);
      const pageErrors = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== ORIGIN) return route.abort();
        try {
          const body = await readFile(join(out, decodeURIComponent(url.pathname)));
          return route.fulfill({
            status: 200,
            body,
            contentType: TYPES[extname(url.pathname)] ?? "application/octet-stream",
          });
        } catch {
          return route.fulfill({ status: 404, body: "" });
        }
      });

      await page.goto(`${ORIGIN}/index.html`);
      await page.getByRole("heading", { name: "Working now" }).waitFor({ state: "visible" });
      await page.getByRole("heading", { name: "Today" }).waitFor({ state: "visible" });

      const metrics = await page.evaluate(() => {
        const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        const working = document.querySelector('[data-activity-section="working-now"]');
        const stream = document.querySelector('[data-activity-section="recent-stream"]');
        const orderOk = Boolean(
          working &&
            stream &&
            (working.compareDocumentPosition(stream) & Node.DOCUMENT_POSITION_FOLLOWING),
        );
        const lines = [...document.querySelectorAll(".lens-act-line")].map((el) => {
          const r = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return {
            height: Math.round(r.height),
            overflow: style.overflow,
            textOverflow: style.textOverflow,
            whiteSpace: style.whiteSpace,
          };
        });
        const rowsOverflow = [...document.querySelectorAll(".lens-act-row, .lens-act-working-item")].some(
          (el) => el.getBoundingClientRect().right > window.innerWidth + 1,
        );
        const autoRow = document.querySelector('[data-activity-auto="true"]');
        const dayHeaders = [...document.querySelectorAll(".lens-act-day-head")].map((el) =>
          el.textContent?.trim(),
        );
        return { docOverflow, orderOk, lines, rowsOverflow, hasAutoRow: Boolean(autoRow), dayHeaders };
      });

      check(`${at}: zero page errors`, () => assert.deepEqual(pageErrors, []));
      check(`${at}: zero horizontal document overflow`, () => assert.equal(metrics.docOverflow, false));
      check(`${at}: zero row right-edge overflow`, () => assert.equal(metrics.rowsOverflow, false));
      check(`${at}: Working now precedes Recent stream`, () => assert.equal(metrics.orderOk, true));
      check(`${at}: day headers Today and Yesterday rendered`, () =>
        assert.deepEqual(metrics.dayHeaders, ["Today", "Yesterday"]),
      );
      check(`${at}: auto update row marked`, () => assert.equal(metrics.hasAutoRow, true));
      check(`${at}: every activity line stays single-line with ellipsis`, () => {
        assert.ok(metrics.lines.length >= 3);
        for (const line of metrics.lines) {
          assert.ok(line.height <= 26, `line wrapped to ${line.height}px`);
          assert.equal(line.whiteSpace, "nowrap");
          assert.equal(line.textOverflow, "ellipsis");
        }
      });

      // Verify interactive click on ticket chip in Working now
      await page.getByRole("button", { name: "Open T-306" }).click();
      const firstNav = await page.getByTestId("last-nav").textContent();
      check(`${at}: clicking Working now ticket chip opens T-306`, () => assert.equal(firstNav, "task:T-306"));

      // Verify Load older appends older day group
      await page.getByRole("button", { name: "Load older" }).click();
      await page.getByText("Opened discussion: Release checklist for T-306").waitFor({ state: "visible" });
      const overflowAfterLoad = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      check(`${at}: zero overflow after Load older`, () => assert.equal(overflowAfterLoad, false));

      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await rm(out, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`FAIL (${failures.length} failed, ${passed} passed):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS (${passed} checks across ${WIDTHS.join(", ")}px)`);
