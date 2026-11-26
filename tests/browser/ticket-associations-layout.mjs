// Real Chromium layout verification for T-269 Ticket Associations at
// 360px, 630px, and 1400px viewports.
//
// Run: node tests/browser/ticket-associations-layout.mjs
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/ticket-associations");
const out = await mkdtemp(join(tmpdir(), "lens-ticket-associations-"));
const ORIGIN = "http://fixture.invalid";
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".json": "application/json",
};

const WIDTHS = [360, 630, 1400];
const failures = [];
let cases = 0;

function check(label, fn) {
  cases += 1;
  try {
    fn();
  } catch (error) {
    failures.push(`${label}: ${error.message.split("\n")[0]}`);
  }
}

try {
  await build({
    root: fixture,
    base: "/",
    logLevel: "error",
    plugins: [react()],
    resolve: { alias: { "@": join(root, "src") } },
    build: { outDir: out, emptyOutDir: true },
  });

  const browser = await chromium.launch();
  try {
    for (const width of WIDTHS) {
      const at = `${width}px`;
      const page = await browser.newPage({ viewport: { width, height: 1000 } });
      page.setDefaultTimeout(10_000);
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
      await page.locator('[data-section="documents"] .lens-assoc-thumb-img').first().waitFor({ state: "visible" });
      await page.waitForTimeout(200);

      const report = await page.evaluate(() => {
        const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
        const openCard = document.querySelector('[data-fixture="open-card"]');
        const closedRow = document.querySelector('[data-fixture="closed-row"]');
        const boardCard = document.querySelector('[data-fixture="board-card"]');

        const rectOf = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };

        const descEl = openCard?.querySelector(".lens-board-detail-description") ?? null;
        const subtasksEl = openCard?.querySelector(".lens-task-subtasks")?.closest("section") ?? null;
        const docsEl = openCard?.querySelector('[data-section="documents"]') ?? null;
        const relatedEl = openCard?.querySelector('[data-section="related"]') ?? null;
        const discEl = openCard?.querySelector(".lens-task-col-discussion") ?? null;

        const follows = (a, b) =>
          Boolean(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));

        const thumbs = Array.from(openCard?.querySelectorAll(".lens-assoc-thumb-img") ?? []).map((img) => {
          const r = img.getBoundingClientRect();
          return {
            src: img.getAttribute("src") ?? "",
            naturalWidth: img.naturalWidth,
            naturalHeight: img.naturalHeight,
            width: r.width,
            height: r.height,
            aspect: r.height > 0 ? r.width / r.height : 0,
          };
        });

        const openBlocked = rectOf(openCard?.querySelector('[data-blocked-chip="true"]'));
        const closedBlocked = rectOf(closedRow?.querySelector('[data-assoc-blocked="true"]'));
        const closedDocs = rectOf(closedRow?.querySelector('[data-assoc-docs="5"]'));
        const closedLinks = rectOf(closedRow?.querySelector('[data-assoc-links="2"]'));
        const cardBlocked = rectOf(boardCard?.querySelector('[data-assoc-blocked="true"]'));
        const cardDocs = rectOf(boardCard?.querySelector('[data-assoc-docs="5"]'));
        const cardLinks = rectOf(boardCard?.querySelector('[data-assoc-links="2"]'));

        return {
          overflow,
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          bounds: {
            desc: rectOf(descEl),
            subtasks: rectOf(subtasksEl),
            docs: rectOf(docsEl),
            related: rectOf(relatedEl),
            disc: rectOf(discEl),
          },
          domOrderOk:
            follows(descEl, subtasksEl) &&
            follows(subtasksEl, docsEl) &&
            follows(docsEl, relatedEl) &&
            follows(relatedEl, discEl),
          thumbs,
          openBlocked,
          closedBlocked,
          closedDocs,
          closedLinks,
          cardBlocked,
          cardDocs,
          cardLinks,
        };
      });

      check(`${at}: no page errors (${pageErrors.join("; ")})`, () => assert.deepEqual(pageErrors, []));
      check(
        `${at}: zero horizontal overflow (${report.scrollWidth} <= ${report.clientWidth})`,
        () => assert.equal(report.overflow, false),
      );

      for (const [name, box] of Object.entries(report.bounds)) {
        check(`${at}: ${name} has non-zero visible bounds`, () => {
          assert.ok(box && box.width > 0 && box.height > 0);
        });
      }

      check(`${at}: DOM section order Description < Subtasks < Documents < Related < Discussion`, () => {
        assert.equal(report.domOrderOk, true);
      });

      if (width < 1000) {
        check(`${at}: vertical visual order Description < Subtasks < Documents < Related < Discussion`, () => {
          const { desc, subtasks, docs, related, disc } = report.bounds;
          assert.ok(desc.top < subtasks.top);
          assert.ok(subtasks.top < docs.top);
          assert.ok(docs.top < related.top);
          assert.ok(related.top < disc.top);
        });
      } else {
        check(`${at}: wide layout vertical order (Subtasks < Documents < Related and Description < Discussion)`, () => {
          const { desc, subtasks, docs, related, disc } = report.bounds;
          assert.ok(subtasks.top < docs.top);
          assert.ok(docs.top < related.top);
          assert.ok(desc.top < disc.top);
        });
      }

      check(`${at}: 2 thumbnails decoded with naturalWidth > 0, safe data URL, and ~16:10 aspect`, () => {
        assert.equal(report.thumbs.length, 2);
        for (const t of report.thumbs) {
          assert.ok(t.src.startsWith("data:image/"), "thumbnail must use data:image URL, never file://");
          assert.ok(t.naturalWidth > 0 && t.naturalHeight > 0, "thumbnail must decode");
          assert.ok(t.width > 40 && t.height > 20, "thumbnail must have visible size");
          assert.ok(Math.abs(t.aspect - 1.6) < 0.25, `expected ~1.6 aspect, got ${t.aspect.toFixed(2)}`);
        }
      });

      check(`${at}: Blocked chip visible on open card`, () => {
        assert.ok(report.openBlocked && report.openBlocked.width > 0 && report.openBlocked.height > 0);
      });
      check(`${at}: Blocked mark + doc/link counts visible on closed row`, () => {
        assert.ok(report.closedBlocked && report.closedBlocked.width > 0);
        assert.ok(report.closedDocs && report.closedDocs.width > 0);
        assert.ok(report.closedLinks && report.closedLinks.width > 0);
      });
      check(`${at}: Blocked mark + doc/link counts visible on board card`, () => {
        assert.ok(report.cardBlocked && report.cardBlocked.width > 0);
        assert.ok(report.cardDocs && report.cardDocs.width > 0);
        assert.ok(report.cardLinks && report.cardLinks.width > 0);
      });

      if (width === 1400) {
        // Column width changes independently of the window when the rail opens.
        for (const [fixture, footer, age, counts] of [
          ["board-card", ".lens-project-action-card-meta", ".lens-project-action-age", ".lens-assoc-mark, .lens-task-submark"],
          ["project-card", ".lens-abc-foot", ".lens-abl-age", ".lens-abl-sub, .lens-abl-talk"],
        ]) {
          const card = page.locator(`[data-fixture="${fixture}"]`);
          for (const [width, showTime, showCounts] of [[320, true, true], [195, false, true], [135, false, false], [320, true, true]]) {
            await card.evaluate((node, width) => { node.style.width = `${width}px`; }, width);
            const state = await card.locator(footer).evaluate((node, { age, counts }) => ({
              fits: node.scrollWidth <= node.clientWidth + 1,
              time: node.querySelector(age).getBoundingClientRect().width > 0,
              counts: [...node.querySelectorAll(counts)].map(count => count.getBoundingClientRect().width > 0),
            }), { age, counts });
            check(`${fixture} at ${width}px: age then counts yield, every mark fits`, () => {
              assert.ok(state.fits);
              assert.equal(state.time, showTime);
              assert.ok(state.counts.length >= 2 && state.counts.every(shown => shown === showCounts));
            });
          }
        }

        // Real Playwright drag-and-drop from a real FileTreeRow onto the open ticket card's Documents section.
        const fileRow = page
          .locator('[data-fixture="file-tree-pane"] .file-tree-row', { hasText: "dragged-spec.md" })
          .first();
        const dropTarget = page.locator('[data-fixture="open-card"] [data-section="documents"]');
        await fileRow.waitFor({ state: "visible" });
        await fileRow.dragTo(dropTarget);
        const addedRow = dropTarget.locator(".lens-assoc-dname", { hasText: "dragged-spec.md" });
        await addedRow.waitFor({ state: "visible", timeout: 5_000 });
        const transferred = await page.evaluate(() => window.__lastAddedDoc ?? null);
        check(`${at}: real FileTreeRow drag-and-drop transfers application/x-lens-file-path and adds document row`, () => {
          assert.deepEqual(transferred, {
            item_id: "t242",
            kind: "file",
            target: "/home/developer/Projects/lens/docs/dragged-spec.md",
          });
        });
      }

      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await rm(out, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`FAIL ${fileURLToPath(import.meta.url)}: ${failures.length} of ${cases} cases`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`PASS ${fileURLToPath(import.meta.url)}: ${cases} Chromium layout checks across 360px, 630px, 1400px`);
}
