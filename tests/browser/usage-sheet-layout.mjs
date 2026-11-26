// Run: node tests/browser/usage-sheet-layout.mjs
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
const { output } = await build({
  configFile: false, logLevel: "error", plugins: [react()],
  resolve: { alias: {
    "@/ui/extensions/host": path("./fixtures/usage-sheet/navigation.ts"),
    "@": path("../../src"),
  } },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    lib: { entry: path("./fixtures/usage-sheet/main.tsx"), name: "UsagePaneFixture", formats: ["iife"] },
    write: false, minify: false,
  },
}).then(results => Array.isArray(results) ? results[0] : results);

const browser = await chromium.launch();
try {
  for (const viewport of [{width: 1360, height: 800}, {width: 960, height: 580}]) {
    const page = await browser.newPage({ viewport, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    await page.setContent('<style>*{box-sizing:border-box}body{margin:0}</style><div id="root"></div>');
    await page.addStyleTag({content: output.find(file => file.fileName.endsWith(".css")).source});
    await page.addScriptTag({content: output.find(file => file.type === "chunk").code});
    const opener = page.getByRole("button", {name: "Open usage quick view"});
    await opener.click();
    const sheet = page.getByRole("dialog", {name: "Usage"});
    await sheet.waitFor();
    const pane = await page.locator(".lens-projects-dashboard").boundingBox();
    const overlay = await page.locator(".usage-sheet-overlay").boundingBox();
    const panel = await sheet.boundingBox();
    assert.deepEqual(overlay, pane, "Only the Projects pane may be dimmed");
    assert.equal(panel.x, pane.x);
    assert.equal(panel.width, pane.width);
    assert.ok(panel.y > pane.y && Math.abs(panel.y + panel.height - pane.y - pane.height) < 1,
      "The sheet must rise from the bottom of its pane");

    for (const name of ["Sidebar action", "Chat rail action"]) {
      const action = page.getByRole("button", {name});
      await action.click();
      assert.equal(await action.getAttribute("aria-pressed"), "true", name);
      assert.ok(await sheet.isVisible());
    }
    await sheet.getByRole("button", {name: "Close usage"}).focus();
    await page.keyboard.press("Escape");
    await sheet.waitFor({state: "detached"});
    assert.ok(await opener.evaluate(button => document.activeElement === button));
    console.log(`PASS ${viewport.width}×${viewport.height}: overlay ${overlay.width}×${overlay.height} at (${overlay.x}, ${overlay.y}); both rails operable`);
    await page.close();
  }
} finally {
  await browser.close();
}
