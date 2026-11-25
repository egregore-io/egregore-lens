// Real Chromium layout check for T-278 Stage 2 (Updates section on tickets,
// closed-row latest-update kind mark, board-card kind mark, and single-line
// empty Discussion collapse) at 360px, 630px, and 1400px.
//
// Run: node tests/browser/ticket-updates-layout.mjs
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/ticket-updates");
const out = await mkdtemp(join(tmpdir(), "lens-ticket-updates-"));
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
      await page.getByText("Round 2 sent to prism").waitFor({ state: "visible" });
      await page.getByText("No questions").waitFor({ state: "visible" });

      const initial = await page.evaluate(() => {
        const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        const openCard = document.querySelector(".lens-task-open");
        const desc = openCard.querySelector(".lens-task-text");
        const subtasks = [...openCard.querySelectorAll(".lens-task-section-label")].find(
          (el) => el.textContent?.trim() === "Subtasks",
        )?.closest("section");
        const updates = openCard.querySelector(".lens-upd-sec");
        const discussion = openCard.querySelector(".lens-upd-disc-collapsed");
        const closedRow = document.querySelector('[data-testid="closed-row"]');
        const closedMark = closedRow?.querySelector('[data-update-mark="shipped"]');
        const boardCard = document.querySelector('[data-testid="board-card"]');
        const boardMark = boardCard?.querySelector('[data-update-mark="held"]');

        const domOrder =
          Boolean(desc && subtasks && updates && discussion) &&
          Boolean(desc.compareDocumentPosition(subtasks) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          Boolean(subtasks.compareDocumentPosition(updates) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          Boolean(updates.compareDocumentPosition(discussion) & Node.DOCUMENT_POSITION_FOLLOWING);

        const rect = (el) => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            top: Math.round(r.top),
            bottom: Math.round(r.bottom),
            left: Math.round(r.left),
            right: Math.round(r.right),
            width: Math.round(r.width),
            height: Math.round(r.height),
          };
        };

        return {
          docOverflow,
          updatesOverflow: updates.scrollWidth > updates.clientWidth + 1,
          openCardOverflow: openCard.scrollWidth > openCard.clientWidth + 1,
          domOrder,
          descRect: rect(desc),
          subtasksRect: rect(subtasks),
          updatesRect: rect(updates),
          discussionRect: rect(discussion),
          closedRowRect: rect(closedRow),
          closedMarkRect: rect(closedMark),
          closedMarkTitle: closedMark?.getAttribute("title") ?? "",
          boardCardRect: rect(boardCard),
          boardMarkRect: rect(boardMark),
          initialEntries: openCard.querySelectorAll(".lens-upd-entry").length,
          earlierText: openCard.querySelector(".lens-upd-more")?.textContent?.trim() ?? "",
        };
      });

      check(`${at}: no page errors`, () => assert.deepEqual(pageErrors, []));
      check(`${at}: zero horizontal overflow (doc/card/updates)`, () => {
        assert.equal(initial.docOverflow, false);
        assert.equal(initial.openCardOverflow, false);
        assert.equal(initial.updatesOverflow, false);
      });
      check(`${at}: non-zero visible bounds`, () => {
        assert.ok(initial.descRect.width > 0 && initial.descRect.height > 0);
        assert.ok(initial.subtasksRect.width > 0 && initial.subtasksRect.height > 0);
        assert.ok(initial.updatesRect.width > 0 && initial.updatesRect.height > 0);
        assert.ok(initial.discussionRect.width > 0 && initial.discussionRect.height > 0);
      });
      check(`${at}: section order Description -> Subtasks -> Updates -> Discussion`, () => {
        assert.equal(initial.domOrder, true);
        assert.ok(initial.descRect.top < initial.updatesRect.top);
        assert.ok(initial.updatesRect.top < initial.discussionRect.top);
        if (width < 1000) {
          assert.ok(initial.descRect.top < initial.subtasksRect.top);
          assert.ok(initial.subtasksRect.top < initial.updatesRect.top);
        }
      });
      check(`${at}: latest 3 entries shown with 2 earlier button`, () => {
        assert.equal(initial.initialEntries, 3);
        assert.match(initial.earlierText, /2 earlier/i);
      });
      check(`${at}: closed row stays single-line with coloured kind mark`, () => {
        assert.ok(initial.closedRowRect.height > 0 && initial.closedRowRect.height <= 46);
        assert.ok(initial.closedMarkRect.width > 0 && initial.closedMarkRect.height > 0);
        assert.ok(initial.closedMarkRect.right <= initial.closedRowRect.right + 1);
        assert.match(initial.closedMarkTitle, /Merged or shipped/);
      });
      check(`${at}: board card renders coloured kind mark inside bounds`, () => {
        assert.ok(initial.boardMarkRect.width > 0 && initial.boardMarkRect.height > 0);
        assert.ok(initial.boardMarkRect.right <= initial.boardCardRect.right + 1);
      });
      check(`${at}: empty Discussion stays single-line`, () => {
        assert.ok(initial.discussionRect.height > 0 && initial.discussionRect.height <= 52);
      });

      // Unfold "2 earlier" -> 5 entries
      await page.getByRole("button", { name: /2 earlier/i }).click();
      const afterUnfold = await page.evaluate(() => ({
        entries: document.querySelectorAll(".lens-upd-entry").length,
        autoEntries: document.querySelectorAll('[data-update-auto="true"]').length,
        docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      }));
      check(`${at}: 2 earlier unfolds to 5 entries including auto entry`, () => {
        assert.equal(afterUnfold.entries, 5);
        assert.equal(afterUnfold.autoEntries, 1);
        assert.equal(afterUnfold.docOverflow, false);
      });

      // Expand held findings
      await page.getByRole("button", { name: /2 findings/i }).click();
      await page.getByText("Wake timer resets on window focus").waitFor({ state: "visible" });
      const afterFindings = await page.evaluate(() => {
        const list = document.querySelector(".lens-upd-flist");
        const rect = list.getBoundingClientRect();
        return {
          items: list.querySelectorAll("li").length,
          visible: rect.width > 0 && rect.height > 0,
          docOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      });
      check(`${at}: held findings expand cleanly with zero overflow`, () => {
        assert.equal(afterFindings.items, 2);
        assert.equal(afterFindings.visible, true);
        assert.equal(afterFindings.docOverflow, false);
      });

      // Open + update single-line composer and close with Esc
      await page.getByRole("button", { name: /\bupdate\b/i }).click();
      const input = page.getByRole("textbox", { name: /Write an update/i });
      await input.waitFor({ state: "visible" });
      const composerOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      check(`${at}: + update composer has zero horizontal overflow`, () => {
        assert.equal(composerOverflow, false);
      });
      await input.press("Escape");
      await input.waitFor({ state: "detached" });

      // Click Ask on collapsed Discussion -> expands composer
      await page.locator(".lens-upd-ask-btn").click();
      await page.getByRole("textbox", { name: /Start a comment thread/i }).waitFor({ state: "visible" });
      const afterAskOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      check(`${at}: Ask expands Discussion composer with zero overflow`, () => {
        assert.equal(afterAskOverflow, false);
      });

      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await rm(out, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`FAIL (${passed} passed, ${failures.length} failed):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`PASS: ticket-updates-layout (${passed} checks across 360px, 630px, 1400px)`);
