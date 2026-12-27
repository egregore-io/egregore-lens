// Desktop-only verification that cross-feature overrides moved out of
// src/app/styles/projects.css and shell-base.css into component-owned
// @layer lens-features variants without !important, preserving themes, widths,
// text scales, necessary shell constraints, and plugin identity.
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");

const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

test("projects.css has zero !important and shell-base.css retains only drag/freeze/collapse shell constraints", () => {
  const projectsCss = stripComments(read("src/app/styles/projects.css"));
  const shellBaseCss = stripComments(read("src/app/styles/shell-base.css"));

  const projectsImp = projectsCss.match(/!important/g) ?? [];
  assert.equal(projectsImp.length, 0, `expected 0 !important in projects.css, found ${projectsImp.length}`);

  // shell-base.css should keep only the 6 necessary runtime shell constraints:
  // drag transition suppress (1), freezing transition suppress (1), freezing nested
  // pause+transition (2), and @container narrow collapse (2).
  const shellImp = shellBaseCss.match(/!important/g) ?? [];
  assert.equal(shellImp.length, 6, `expected 6 necessary shell constraint !important in shell-base.css, found ${shellImp.length}`);
  assert.doesNotMatch(projectsCss, /\.lens-settings-page\b/);
  assert.doesNotMatch(projectsCss, /\.lens-dialog-frame\b/);
  assert.doesNotMatch(projectsCss, /\.lens-create-project-modal\b/);
  assert.doesNotMatch(shellBaseCss, /\.lens-rail-label\b/);
});

const stylesBundle = [
  read("src/app/layer-order.css"),
  read("src/ui/design/foundations/tokens.css"),
  read("src/ui/design/foundations/typography.css"),
  read("src/ui/design/foundations/space.css"),
  read("src/ui/design/foundations/radius.css"),
  read("src/ui/design/foundations/elevation.css"),
  read("src/ui/design/foundations/motion.css"),
  read("src/app/styles/shell-base.css"),
  read("src/app/styles/projects.css"),
  read("src/ui/design/patterns/patterns.css"),
  read("src/ui/design/patterns/frames/dialogFrame.css"),
  read("src/ui/workbench/chrome/header/header-controls.css"),
  read("src/ui/features/projects/projects-rail.css"),
  read("src/ui/features/app-pages/app-pages.css"),
  // Simulate a plugin stylesheet (unlayered, e.g. plugins/lens.nexus/ui/nexus.css)
  `.nx-btn-primary { background: var(--lens-accent); color: var(--lens-text-on-accent); }`,
  // Simulate a custom theme in @layer lens-theme overriding --lens-accent
  `@layer lens-theme { :root[data-custom-theme="emerald"] { --lens-accent: #10b981; --lens-text-on-accent: #04130d; } }`,
].join("\n");

const browser = await chromium.launch({ headless: true });

try {
  for (const scenario of [
    { name: "dark-17px-desktop", theme: "dark", customTheme: "", uiSize: 17, width: 1440 },
    { name: "light-14px-desktop", theme: "light", customTheme: "", uiSize: 14, width: 1280 },
    { name: "emerald-theme-24px-desktop", theme: "dark", customTheme: "emerald", uiSize: 24, width: 1440 },
  ]) {
    await test(`component-owned desktop variants cascade cleanly (${scenario.name})`, async () => {
      const context = await browser.newContext({
        viewport: { width: scenario.width, height: 900 },
        reducedMotion: "reduce",
      });
      const page = await context.newPage();
      await page.setContent(`<!doctype html><html data-theme="${scenario.theme}" ${scenario.customTheme ? `data-custom-theme="${scenario.customTheme}"` : ""}><head><style>${stylesBundle}</style><style>@layer lens-appearance { :root { --lens-font-ui-size: ${scenario.uiSize}px; } }</style></head><body></body></html>`);
      await page.evaluate(() => {
        document.body.innerHTML = `
          <header class="lens-app-header">
            <div class="lens-header-edge-slot">
              <div class="lens-header-pill-group">
                <button class="lens-header-button" id="hdr-btn"><svg></svg></button>
              </div>
            </div>
            <div class="lens-header-right-zone" id="hdr-right">
              <div class="lens-header-model-group" id="model-group"></div>
            </div>
          </header>
          <aside class="lens-projects-rail" data-lens-slot="rail">
            <div class="bg-panel" id="rail-bg-panel"></div>
            <button class="lens-rail-label" data-rail-active="true" id="rail-active">Active</button>
          </aside>
          <section class="lens-settings-page">
            <div class="lens-settings-drawer">
              <button class="lens-settings-nav-item" data-active="true" id="settings-active">General</button>
            </div>
          </section>
          <div class="lens-dialog-frame lens-create-project-modal" id="create-modal">
            <button type="submit" class="lens-button" id="create-submit">Create</button>
          </div>
          <div class="lens-dialog-frame" id="plugin-modal">
            <button type="submit" class="nx-btn nx-btn-primary" id="plugin-submit">Plugin Submit</button>
          </div>
        `;
      });

      const metrics = await page.evaluate(() => {
        const cs = (id) => getComputedStyle(document.getElementById(id));
        return {
          railPanelBg: cs("rail-bg-panel").backgroundColor,
          railActiveBg: cs("rail-active").backgroundColor,
          settingsActiveBg: cs("settings-active").backgroundColor,
          settingsActiveShadow: cs("settings-active").boxShadow,
          hdrBtnWidth: parseFloat(cs("hdr-btn").width),
          modelGroupDisplay: cs("model-group").display,
          createSubmitBg: cs("create-submit").backgroundColor,
          pluginSubmitBg: cs("plugin-submit").backgroundColor,
          modalBg: cs("create-modal").backgroundColor,
          headerHeight: parseFloat(getComputedStyle(document.querySelector(".lens-app-header")).height),
        };
      });

      assert.equal(metrics.railPanelBg, "rgba(0, 0, 0, 0)", "slot .bg-panel stays transparent without !important");
      assert.notEqual(metrics.railActiveBg, "rgba(0, 0, 0, 0)", "active rail item gets component-owned highlight");
      assert.notEqual(metrics.settingsActiveBg, "rgba(0, 0, 0, 0)", "active settings nav item gets accent-faint fill");
      assert.ok(metrics.settingsActiveShadow.includes("2px"), "active settings nav item keeps inset accent bar");
      assert.equal(metrics.hdrBtnWidth, 28, "pill group header button width wins by specificity without !important");
      assert.equal(metrics.modelGroupDisplay, "grid", "header model group uses component-owned grid layout");
      assert.notEqual(
        metrics.pluginSubmitBg,
        metrics.createSubmitBg,
        "plugin modal submit button keeps its own accent surface without being overridden by core modal rules",
      );
      if (scenario.customTheme === "emerald") {
        assert.equal(metrics.pluginSubmitBg, "rgb(16, 185, 129)", "@layer lens-theme emerald accent propagates cleanly");
      }
      if (scenario.theme === "light") {
        assert.equal(metrics.modalBg, "rgb(246, 243, 236)", "light theme modal background uses paper surface");
      } else {
        assert.equal(metrics.modalBg, "rgb(0, 0, 0)", "dark theme modal background uses pure black");
      }
      if (scenario.uiSize === 24) {
        assert.ok(metrics.headerHeight >= 54, `expected header height to scale at 24px UI size, got ${metrics.headerHeight}`);
      }

      await context.close();
    });
  }
} finally {
  await browser.close();
}
