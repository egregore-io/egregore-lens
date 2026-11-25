// Chromium layout & perf parity check for graduated Vim in CodeMirrorViewer:
// verifies persistent mode bar + Lens-themed fat cursor, wrapped-line j/k/gj/gk,
// viewport H/M/L, Ctrl-d/u/f/b scrolling, and 20k-line keystroke responsiveness.
//
// Run: node tests/browser/editor-vim-parity.mjs
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/editor-vim-parity");
const out = await mkdtemp(join(tmpdir(), "lens-editor-vim-parity-"));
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

async function openScenario(browser, scenario) {
  const page = await browser.newPage({ viewport: { width: 960, height: 600 } });
  page.setDefaultTimeout(10_000);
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
  await page.goto(`${ORIGIN}/index.html?scenario=${scenario}`);
  await page.locator(".cm-vim-panel").waitFor({ state: "visible" });
  await page.locator(".cm-content").click();
  await page.waitForTimeout(50);
  return page;
}

const readCursor = (page) =>
  page.evaluate(() => {
    const rootEl = document.getElementById("vim-fixture-root");
    return {
      line: Number(rootEl?.getAttribute("data-cursor-line") ?? "0"),
      col: Number(rootEl?.getAttribute("data-cursor-col") ?? "0"),
    };
  });

try {
  await build({
    configFile: false,
    root: fixture,
    base: "./",
    logLevel: "error",
    plugins: [react()],
    resolve: {
      alias: { "@": join(root, "src") },
      dedupe: [
        "react",
        "react-dom",
        "@codemirror/state",
        "@codemirror/view",
        "@codemirror/language",
        "@codemirror/commands",
        "@lezer/common",
        "@lezer/highlight",
      ],
    },
    define: {
      __LENS_VERSION__: JSON.stringify("fixture"),
      __LENS_EDITOR_PREVIEW__: "false",
    },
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
    // 1. Mode bar + themed fat cursor + H/M/L + Ctrl-d/u/f/b scrolling
    {
      const page = await openScenario(browser, "scroll");
      const modeText = await page.locator(".cm-vim-panel").textContent();
      check(`mode bar shows --NORMAL-- (${JSON.stringify(modeText)})`, () => {
        assert.ok(modeText && modeText.includes("--NORMAL--"));
      });

      const cursorInfo = await page.evaluate(() => {
        const el = document.querySelector(".cm-fat-cursor");
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          width: rect.width,
          height: rect.height,
          bg: style.backgroundColor,
        };
      });
      check(`fat cursor is visible and themed (not #ff9696): ${JSON.stringify(cursorInfo)}`, () => {
        assert.ok(cursorInfo && cursorInfo.height > 0 && cursorInfo.width > 0);
        assert.notEqual(cursorInfo.bg, "rgb(255, 150, 150)");
      });

      // Mode transitions in persistent bar
      await page.keyboard.press("i");
      const insertText = await page.locator(".cm-vim-panel").textContent();
      await page.keyboard.press("Escape");
      await page.keyboard.press("v");
      const visualText = await page.locator(".cm-vim-panel").textContent();
      await page.keyboard.press("Escape");
      const backNormal = await page.locator(".cm-vim-panel").textContent();
      check("mode bar updates across INSERT, VISUAL, and NORMAL", () => {
        assert.ok(insertText?.includes("--INSERT--"));
        assert.ok(visualText?.includes("--VISUAL--"));
        assert.ok(backNormal?.includes("--NORMAL--"));
      });

      // H / M / L viewport motions
      await page.keyboard.press("L");
      const lCur = await readCursor(page);
      await page.keyboard.press("M");
      const mCur = await readCursor(page);
      await page.keyboard.press("H");
      const hCur = await readCursor(page);
      check(`H (${hCur.line}) < M (${mCur.line}) < L (${lCur.line})`, () => {
        assert.ok(hCur.line < mCur.line && mCur.line < lCur.line);
      });

      // Ctrl-d / Ctrl-u / Ctrl-f / Ctrl-b scrolling
      await page.keyboard.press("g");
      await page.keyboard.press("g");
      const topLine = (await readCursor(page)).line;
      await page.keyboard.press("Control+d");
      const afterD = (await readCursor(page)).line;
      await page.keyboard.press("Control+u");
      const afterU = (await readCursor(page)).line;
      await page.keyboard.press("Control+f");
      const afterF = (await readCursor(page)).line;
      await page.keyboard.press("Control+b");
      const afterB = (await readCursor(page)).line;
      check(
        `scrolling: top=${topLine}, Ctrl-d->${afterD}, Ctrl-u->${afterU}, Ctrl-f->${afterF}, Ctrl-b->${afterB}`,
        () => {
          assert.ok(afterD > topLine);
          assert.ok(afterU < afterD);
          assert.ok(afterF > topLine);
          assert.ok(afterB < afterF);
        },
      );
      await page.close();
    }

    // 2. Wrapped-line j / k / gj / gk
    {
      const page = await openScenario(browser, "wrap");
      await page.keyboard.press("g");
      await page.keyboard.press("g");
      await page.keyboard.press("0");
      await page.keyboard.press("l");
      await page.keyboard.press("l");
      const start = await readCursor(page);
      await page.keyboard.press("g");
      await page.keyboard.press("j");
      const afterGj = await readCursor(page);
      await page.keyboard.press("g");
      await page.keyboard.press("k");
      const afterGk = await readCursor(page);
      await page.keyboard.press("j");
      const afterJ = await readCursor(page);
      await page.keyboard.press("k");
      const afterK = await readCursor(page);
      check(
        `wrapped gj stays on line 1 with col>start and gk returns (start=${start.line}:${start.col}, gj=${afterGj.line}:${afterGj.col}, gk=${afterGk.line}:${afterGk.col})`,
        () => {
          assert.equal(afterGj.line, 1);
          assert.ok(afterGj.col > start.col);
          assert.equal(afterGk.line, 1);
          assert.equal(afterGk.col, start.col);
        },
      );
      check(`logical j moves to line 2 and k back to line 1 (j=${afterJ.line}, k=${afterK.line})`, () => {
        assert.equal(afterJ.line, 2);
        assert.equal(afterK.line, 1);
      });
      await page.close();
    }

    // 3. Large document (20k lines) keystroke & motion responsiveness
    {
      const page = await openScenario(browser, "large");
      const keys = [
        ...Array.from({ length: 15 }, () => "j"),
        "w", "w", "b", "Control+d", "Control+d", "Control+u",
        "Shift+G", "k", "k", "g", "g",
      ];
      const times = [];
      const totalStart = performance.now();
      for (const k of keys) {
        const t0 = performance.now();
        await page.keyboard.press(k);
        times.push(performance.now() - t0);
      }
      const totalMs = performance.now() - totalStart;
      const avgMs = times.reduce((a, b) => a + b, 0) / times.length;
      const maxMs = Math.max(...times);
      const endCur = await readCursor(page);
      await page.keyboard.press("Shift+G");
      const lastCur = await readCursor(page);
      check(
        `20k-line doc motions responsive (avg=${avgMs.toFixed(1)}ms, max=${maxMs.toFixed(1)}ms, total=${totalMs.toFixed(0)}ms, gg=${endCur.line}, G=${lastCur.line})`,
        () => {
          assert.equal(endCur.line, 1);
          assert.equal(lastCur.line, 20_000);
          assert.ok(avgMs < 80, `avg ${avgMs.toFixed(1)}ms >= 80ms`);
          assert.ok(totalMs < 2500, `total ${totalMs.toFixed(0)}ms >= 2500ms`);
        },
      );
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  await rm(out, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`FAIL (${failures.length}/${cases}):\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log(`PASS (${cases}/${cases} Chromium Vim parity checks)`);
