// Chromium layout check for FileViewer (.file-preview) chrome rows vs body height:
// mounts the real FileViewer in a 900px-tall pane with shipped CSS across Read,
// Edit (.file-edit-bar), read-only refusal (.file-readonly-banner), historical
// version preview (.file-version-preview-bar), and Markdown + LocalhostTracker.
//
// Run: node tests/browser/file-viewer-layout.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/file-viewer-layout");
const out = await mkdtemp(join(tmpdir(), "lens-file-viewer-layout-"));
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

function measureLayout() {
  const heightOf = (selector) => {
    const el = document.querySelector(selector);
    if (!el) return null;
    return Math.round(el.getBoundingClientRect().height);
  };
  const md = document.querySelector(".markdown-file-preview");
  return {
    preview: heightOf(".file-preview"),
    tabs: heightOf(".file-preview-tabs"),
    pathBar: heightOf(".file-path-bar"),
    modeBar: heightOf(".file-mode-bar"),
    editBar: heightOf(".file-edit-bar"),
    readonlyBanner: heightOf(".file-readonly-banner"),
    versionBar: heightOf(".file-version-preview-bar"),
    body: heightOf(".file-preview-body"),
    main: heightOf(".file-preview-main"),
    cmEditor: heightOf(".cm-editor"),
    markdown: heightOf(".markdown-file-preview"),
    markdownScrolls: md ? md.scrollHeight > md.clientHeight + 1 : null,
    localhost: heightOf(".localhost-tracker"),
    statusBar: heightOf(".file-preview-status-bar"),
  };
}

async function openScenario(browser, query = "") {
  const page = await browser.newPage({ viewport: { width: 960, height: 900 } });
  page.setDefaultTimeout(8_000);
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
  await page.goto(`${ORIGIN}/index.html${query}`);
  await page.locator(".file-mode-bar").waitFor({ state: "visible" });
  return page;
}

try {
  await build({
    configFile: false,
    root: fixture,
    base: "./",
    logLevel: "error",
    plugins: [react()],
    resolve: { alias: { "@": join(root, "src") } },
    define: { __LENS_VERSION__: JSON.stringify("fixture"), __LENS_EDITOR_PREVIEW__: "false" },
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
    // 1. Read mode (code file) + Edit mode (.file-edit-bar)
    {
      const page = await openScenario(browser, "?scenario=code");
      await page.locator(".cm-editor").waitFor({ state: "visible" });
      const readMetrics = await page.evaluate(measureLayout);
      check(`read: modeBar is one row (${readMetrics.modeBar}px <= 48)`, () => {
        assert.ok(readMetrics.modeBar !== null && readMetrics.modeBar >= 28 && readMetrics.modeBar <= 48);
      });
      check(`read: tabs (${readMetrics.tabs}px), pathBar (${readMetrics.pathBar}px), statusBar (${readMetrics.statusBar}px) stay compact`, () => {
        assert.ok(readMetrics.tabs !== null && readMetrics.tabs <= 48);
        assert.ok(readMetrics.pathBar !== null && readMetrics.pathBar <= 56);
        assert.ok(readMetrics.statusBar !== null && readMetrics.statusBar <= 36);
      });
      check(`read: body fills remaining height (${readMetrics.body}px >= 650)`, () => {
        assert.ok(readMetrics.body !== null && readMetrics.body >= 650);
      });
      check(`read: cm-editor fills body (${readMetrics.cmEditor}px >= 650)`, () => {
        assert.ok(readMetrics.cmEditor !== null && readMetrics.cmEditor >= 650);
      });

      await page.getByRole("button", { name: "Edit file" }).click();
      await page.locator(".file-edit-bar").waitFor({ state: "visible" });
      const editMetrics = await page.evaluate(measureLayout);
      check(`edit: modeBar is one row (${editMetrics.modeBar}px <= 48)`, () => {
        assert.ok(editMetrics.modeBar !== null && editMetrics.modeBar >= 28 && editMetrics.modeBar <= 48);
      });
      check(`edit: editBar is one row (${editMetrics.editBar}px <= 56)`, () => {
        assert.ok(editMetrics.editBar !== null && editMetrics.editBar >= 32 && editMetrics.editBar <= 56);
      });
      check(`edit: body fills remaining height (${editMetrics.body}px >= 650)`, () => {
        assert.ok(editMetrics.body !== null && editMetrics.body >= 650);
      });
      check(`edit: cm-editor fills body (${editMetrics.cmEditor}px >= 650)`, () => {
        assert.ok(editMetrics.cmEditor !== null && editMetrics.cmEditor >= 650);
      });
      await page.close();
    }

    // 2. Read-only refusal banner (.file-readonly-banner)
    {
      const page = await openScenario(browser, "?scenario=readonly-refusal");
      await page.locator(".cm-editor").waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Edit file" }).click();
      await page.locator(".file-readonly-banner").waitFor({ state: "visible" });
      const m = await page.evaluate(measureLayout);
      check(`readonly-banner: modeBar is one row (${m.modeBar}px <= 48)`, () => {
        assert.ok(m.modeBar !== null && m.modeBar <= 48);
      });
      check(`readonly-banner: banner stays compact (${m.readonlyBanner}px <= 64)`, () => {
        assert.ok(m.readonlyBanner !== null && m.readonlyBanner <= 64);
      });
      check(`readonly-banner: body fills remaining height (${m.body}px >= 650)`, () => {
        assert.ok(m.body !== null && m.body >= 650);
      });
      await page.close();
    }

    // 3. Historical version preview (.file-version-preview-bar)
    {
      const page = await openScenario(browser, "?scenario=version-preview");
      await page.locator(".file-version-preview-bar").waitFor({ state: "visible" });
      const m = await page.evaluate(measureLayout);
      check(`version-preview: modeBar is one row (${m.modeBar}px <= 48)`, () => {
        assert.ok(m.modeBar !== null && m.modeBar <= 48);
      });
      check(`version-preview: versionBar stays compact (${m.versionBar}px <= 56)`, () => {
        assert.ok(m.versionBar !== null && m.versionBar <= 56);
      });
      check(`version-preview: body fills remaining height (${m.body}px >= 650)`, () => {
        assert.ok(m.body !== null && m.body >= 650);
      });
      await page.close();
    }

    // 4. Markdown Preview + LocalhostTracker (.localhost-tracker)
    {
      const page = await openScenario(browser, "?scenario=markdown-localhost");
      await page.locator(".markdown-file-preview").waitFor({ state: "visible" });
      const m = await page.evaluate(measureLayout);
      check(`markdown-localhost: modeBar is one row (${m.modeBar}px <= 48)`, () => {
        assert.ok(m.modeBar !== null && m.modeBar <= 48);
      });
      check(`markdown-localhost: localhost tracker stays compact (${m.localhost}px <= 48)`, () => {
        assert.ok(m.localhost !== null && m.localhost <= 48);
      });
      check(`markdown-localhost: body fills remaining height (${m.body}px >= 650)`, () => {
        assert.ok(m.body !== null && m.body >= 650);
      });
      check(`markdown-localhost: markdown preview fills body (${m.markdown}px >= 650) and scrolls`, () => {
        assert.ok(m.markdown !== null && m.markdown >= 650);
        assert.equal(m.markdownScrolls, true);
      });
      await page.close();
    }
    // Physically open an item or the encompassing list from the Preview margin,
    // then submit in the actual comment panel. Assert the subject at the bridge.
    const decisionBytes = await readFile(join(fixture, "editor-decisions.md"));
    const decisionHash = "sha256:" + createHash("sha256").update("\n".repeat(29)).update(decisionBytes).digest("hex");
    const decisionLines = decisionBytes.toString("utf8").split("\n");
    for (const [label, startLine, endLine, block] of [
      ["Comment on this item (L36–38)", 36, 38, "list_item"],
      ["Comment on this list (L32–42)", 32, 42, "list"],
    ]) {
      const page = await openScenario(browser, `?scenario=list-comments&contentHash=${encodeURIComponent(decisionHash)}`);
      try {
        await page.getByText("Open files with mixed line endings", { exact: false }).first().hover();
        const control = page.getByRole("button", { name: label, exact: true });
        await control.and(page.locator('[data-visible="true"]')).waitFor({ state: "visible" });
        await control.click();
        await page.getByRole("textbox", { name: "Start a comment thread" }).fill("Verify placement.");
        await page.getByRole("button", { name: "Save comment", exact: true }).click();
        await page.getByRole("article", { name: "Comment thread TH-1" })
          .getByTitle("Verify placement.", { exact: true }).waitFor({ state: "visible" });
        const subjects = await page.evaluate(() => window.openedFileThreads());
        check(label, () => {
          assert.equal(subjects.length, 1);
          const [subject] = subjects;
          assert.equal(subject.path, "/repo/editor-decisions.md");
          assert.equal(subject.startLine, startLine);
          assert.equal(subject.endLine, endLine);
          assert.equal(subject.anchor, decisionLines.slice(startLine - 30, endLine - 29).join("\n"));
          assert.equal(subject.block, block, `saved block was ${subject.block}, expected ${block}`);
          assert.equal(subject.quote ?? null, null);
          if (block === "list_item") assert.equal(subject.contentHash, decisionHash);
          else assert.equal(Object.hasOwn(subject, "contentHash"), false);
        });
      } finally {
        await page.close();
      }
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
  console.log(`PASS ${fileURLToPath(import.meta.url)}: ${cases} Chromium file-viewer layout cases`);
}
