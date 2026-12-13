// node tests/browser/phone-files-drawer.mjs
// Real touch events, actual Files drawer controls and styles; no server or IPC.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";

const entry = `
  import { createRoot } from "react-dom/client";
  import { createElement } from "react";
  import { PhoneFilesGrip } from "@/ui/workbench/layout/PhoneFilesGrip";
  import { setPhoneFilesDrawer, usePhoneFilesDrawer } from "@/stores/workbench/layout/phoneFilesDrawer";
  import "@/ui/design/foundations/tokens.css";
  import "@/ui/workbench/layout/tiling.css";
  import "@/app/styles/projects.css";
  import "@/app/styles/shell-base.css";
  import "@/app/mobile.css";
  function Fixture() {
    if (!usePhoneFilesDrawer()) return null;
    return createElement("div", { className: "lens-tiled-main", "data-phone-files-drawer": "" },
      createElement(PhoneFilesGrip), createElement("div", { className: "lens-tile-region" }));
  }
  setPhoneFilesDrawer("fixture");
  createRoot(document.querySelector(".lens-tiled-content-row")).render(createElement(Fixture));
`;
const { output } = await build({
  configFile: false, logLevel: "error",
  resolve: { alias: { "@": resolve("src") } },
  plugins: [{
    name: "drawer-fixture",
    resolveId: id => id === "drawer-fixture" ? id : null,
    load: id => id === "drawer-fixture" ? entry : null,
  }],
  build: { write: false, minify: false, rollupOptions: { input: "drawer-fixture" } },
});
const browser = await chromium.launch();
try {
  for (const width of [360, 390, 430]) {
    const page = await browser.newPage({
      viewport: { width, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: "reduce",
    });
    page.setDefaultTimeout(2500);
    await page.setContent(`<html data-lens-mobile data-lens-phone>
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <body><div class="lens-tiled-content-row"></div></body></html>`);
    for (const file of output) {
      if (file.fileName.endsWith(".css")) await page.addStyleTag({ content: file.source });
    }
    await page.addScriptTag({ content: output.find(file => file.isEntry).code, type: "module" });
    const drawer = page.locator("[data-phone-files-drawer]");
    const grip = page.locator(".lens-files-grip");
    const header = page.locator(".lens-files-drawer-head");
    const close = page.getByRole("button", { name: "Close Files drawer" });
    await close.waitFor();
    // Touch focus persists after a tap. The desktop focus-within rule must
    // not leave a second handle visible next to either phone drawer grip.
    for (const attr of ["data-phone-more-drawer", "data-phone-files-drawer"]) {
      const sizes = await page.evaluate(attr => {
        const host = document.createElement("div");
        host.setAttribute(attr, "");
        const list = document.createElement("div");
        list.style.cssText = "overflow:auto;height:80px";
        list.innerHTML = '<button>Agent</button><div style="height:300px"></div>';
        host.append(list);
        document.body.append(host);
        list.firstChild.focus();
        const thumb = () => getComputedStyle(list, "::-webkit-scrollbar-thumb").backgroundColor;
        const idle = thumb();
        list.dataset.lensScrolling = "true";
        const scrolling = thumb();
        const width = getComputedStyle(list, "::-webkit-scrollbar").width;
        host.remove();
        return { idle, scrolling, width };
      }, attr);
      assert.equal(sizes.width, "3px", attr);
      assert.equal(sizes.idle, "rgba(0, 0, 0, 0)", attr);
      assert.notEqual(sizes.scrolling, sizes.idle, attr);
    }
    const target = await close.boundingBox();
    assert.equal(target.width, 44);
    assert.equal(target.height, 44);
    const cdp = await page.context().newCDPSession(page);
    async function swipe(element, dx) {
      const rect = await element.boundingBox();
      const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
      const point = x => [{ x, y }];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(x) });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(x + dx) });
      if (dx > 0) await page.waitForFunction(() => document.querySelector("[data-phone-files-drawer]").getBoundingClientRect().left > 50);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    assert((await drawer.boundingBox()).x > 0);
    await swipe(header, -70);
    await page.locator(".lens-files-grip[aria-expanded=true]").waitFor();
    assert.deepEqual(await drawer.boundingBox(), { x: 0, y: 0, width, height: 844 });
    await swipe(width === 390 ? header : grip, width * 0.3);
    await drawer.waitFor({ state: "detached" });
    await page.close();
    console.log("Files drawer touch drag passed:", width);
  }
} finally {
  await browser.close();
}
