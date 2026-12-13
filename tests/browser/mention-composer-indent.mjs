// Chromium geometry check for the comment composer's leading owner chip (T-981 r3, real-app
// bug A): typing in a field whose owner chip leads must keep the field's first-line indent
// stable and equal to the chip's own width (plus its gap), never growing with each input,
// and the chip must sit at the start of the first line, not over the typed text. The real
// CommentComposer + mention ink, bundled with the app's shipped CSS, served from memory.
//
// Run: timeout 300s node tests/browser/mention-composer-indent.mjs
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/mention-composer-indent");
const out = await mkdtemp(join(tmpdir(), "lens-mention-composer-indent-"));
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
    const page = await browser.newPage({ viewport: { width: 700, height: 500 } });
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
    const field = page.getByRole("textbox", { name: "Comment on T-1" });
    await field.waitFor();
    await field.click();

    const measure = () => page.evaluate(() => {
      const box = document.querySelector("textarea.lens-comments-input");
      const lead = document.querySelector(".lens-comments-mention-lead");
      if (!box || !lead) return null;
      const gap = parseFloat(getComputedStyle(lead).marginInlineEnd || "0") || 0;
      const leadRect = lead.getBoundingClientRect();
      const boxRect = box.getBoundingClientRect();
      const padding = parseFloat(getComputedStyle(box).paddingLeft || "0") || 0;
      return {
        indent: parseFloat(box.style.textIndent || "0"),
        chip: lead.offsetWidth + gap,
        leadIndent: getComputedStyle(lead).textIndent,
        leadLeft: leadRect.left - (boxRect.left + padding),
        scrollLeft: box.scrollLeft,
      };
    });

    const seen = [];
    for (const key of ["H", "e", "l", "l", "o", " ", "t", "h", "e", "r", "e"]) {
      await page.keyboard.type(key);
      await page.waitForTimeout(30);
      seen.push(await measure());
    }
    const first = seen.find(Boolean);
    check("the owner chip leads once text is typed", () => assert.ok(first, "no leading chip"));
    if (first) {
      check("the indent stays the same over every input", () =>
        assert.deepEqual([...new Set(seen.filter(Boolean).map((s) => Math.round(s.indent)))], [Math.round(first.indent)],
          `indents ${seen.filter(Boolean).map((s) => s.indent).join(", ")}`));
      check("the indent equals the chip's width plus its gap", () => {
        for (const s of seen.filter(Boolean)) assert.ok(Math.abs(s.indent - s.chip) <= 1, `indent ${s.indent} vs chip ${s.chip}`);
      });
      check("the chip is not itself indented", () => {
        for (const s of seen.filter(Boolean)) assert.equal(s.leadIndent, "0px");
      });
      check("the chip sits at the start of the first line", () => {
        for (const s of seen.filter(Boolean)) assert.ok(Math.abs(s.leadLeft) <= 2, `chip ${s.leadLeft}px from the line start`);
      });
      check("the field does not scroll sideways", () => {
        for (const s of seen.filter(Boolean)) assert.equal(s.scrollLeft, 0);
      });
    }
  } finally {
    await browser.close();
  }
} finally {
  await rm(out, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`mention composer indent: ${failures.length} failed\n- ${[...new Set(failures)].join("\n- ")}`);
  process.exit(1);
}
console.log("mention composer indent: indent and chip checks passed");
