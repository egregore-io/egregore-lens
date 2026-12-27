// Chromium check of the dialog windows: one frame for all of them, in dark and light, on a computer and on a phone.
// The windows are the real ones; people, accounts and tickets are made up (fixtures/dialog-windows). No application, backend or network.
//
// Run: node tests/browser/dialog-windows.mjs
// LENS_DIALOGS_BUILD=<dir> takes a page built before with `node tests/browser/dialog-windows.mjs build <dir>`.
// LENS_SHOT=<dir> also writes the pictures there. LENS_CHROMIUM=<path>, LENS_PLAYWRIGHT=<package folder>.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const ORIGIN = "http://fixture.invalid";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
export const WINDOWS = ["switch-account", "detach-account", "delete-track", "rename", "bring-in-theme", "new-channel", "revoke-script", "sign-in", "close-ticket", "role-switch", "who-has-it", "thread-sources", "commits", "contents", "section-list", "create-page", "two-windows"];
/** Those that stand on a page and are opened by a key there. */
const OPENS = { "who-has-it": "Somebody else", "thread-sources": "All sources", "contents": /^(Contents|Find a heading)$/ };

async function buildPage(outDir) {
  const { build } = await import("vite");
  const { default: react } = await import("@vitejs/plugin-react");
  await build({
    configFile: false, root: join(root, "tests/browser/fixtures/dialog-windows"), base: "./", publicDir: join(root, "public"), logLevel: "error", plugins: [react()],
    resolve: { alias: {
      "@": join(root, "src"), "@lens/plugin": join(root, "src/plugin/index.ts"),
      "lucide-react": join(root, "src/ui/design/icons/lensIcons.ts"), "lucide-stock": join(root, "node_modules/lucide-react/dist/esm/lucide-react.mjs"),
    } },
    define: { __LENS_VERSION__: JSON.stringify("fixture"), __LENS_EDITOR_PREVIEW__: "true", __LENS_EGREGORE_CHAT__: "true", __LENS_PANE_SPLITTING__: "true" },
    build: { outDir, emptyOutDir: true, minify: false, target: "esnext", reportCompressedSize: false, chunkSizeWarningLimit: 1e9 },
  });
}
if (process.argv[2] === "build") { await buildPage(resolve(process.argv[3])); process.exit(0); }

const { chromium } = process.env.LENS_PLAYWRIGHT ? createRequire(process.env.LENS_PLAYWRIGHT)("playwright") : await import("playwright");
const shots = process.env.LENS_SHOT, built = process.env.LENS_DIALOGS_BUILD, onlyPictures = process.env.LENS_ONLY_PICTURES === "1";
if (shots) await mkdir(shots, { recursive: true });
const out = built ? resolve(built) : await mkdtemp(join(tmpdir(), "lens-dialog-windows-"));
let browser;
try {
  if (!built) await buildPage(out);
  browser = await chromium.launch({ headless: true, executablePath: process.env.LENS_CHROMIUM || undefined });
  const open = async (name, { width = 1440, height = 900, mode = "dark", theme = "deco" } = {}) => {
    const page = await browser.newPage({ viewport: { width, height } });
    page.setDefaultTimeout(8_000);
    page.faults = [];
    page.on("pageerror", (error) => page.faults.push(error.message));
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== ORIGIN) return route.abort();
      const file = url.pathname.replace(/^\/lens\//, "/");
      try { return await route.fulfill({ status: 200, body: await readFile(join(out, decodeURIComponent(file))), contentType: TYPES[extname(file)] ?? "application/octet-stream" }); }
      catch { return route.fulfill({ status: 404, body: "" }); }
    });
    await page.goto(`${ORIGIN}/index.html?open=${name}&mode=${mode}&theme=${theme}`);
    if (OPENS[name]) await page.getByRole("button", { name: OPENS[name] }).first().click();
    await page.getByRole("dialog").first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(350);
    return page;
  };

  for (const [width, height] of [[1440, 900], [390, 844]]) for (const mode of ["dark", "light"]) for (const name of WINDOWS) {
    const page = await open(name, { width, height, mode });
    if (shots) await page.screenshot({ path: join(shots, `${name}-${width}-${mode}.png`) });
    if (!onlyPictures) {
      const at = `${name} ${width} ${mode}`;
      assert.deepEqual(page.faults, [], at);
      const seen = await page.getByRole("dialog").last().evaluate((panel) => {
        const box = panel.getBoundingClientRect(), style = getComputedStyle(panel), behind = getComputedStyle(panel.parentElement);
        const root = getComputedStyle(document.documentElement);
        const probe = document.body.appendChild(Object.assign(document.createElement("i"), { style: "background:var(--lens-dialog-ground)" }));
        const ground = getComputedStyle(probe).backgroundColor;
        probe.remove();
        const bright = [...panel.querySelectorAll('.lens-dialog-frame-foot .lens-button[data-lens-variant="primary"]')].filter((key) => key.getClientRects().length).length;
        return { left: box.left, right: innerWidth - box.right, bottom: innerHeight - box.bottom, top: box.top, ground: style.backgroundColor === ground, blur: behind.backdropFilter, bright, sideways: panel.scrollWidth - panel.clientWidth, frame: panel.classList.contains("lens-dialog-frame"), color: root.colorScheme };
      });
      assert.ok(seen.frame && seen.ground, `${at}: the shared frame draws it`);
      assert.equal(seen.blur, "none", `${at}: nothing is blurred`);
      assert.ok(seen.bright <= 1, `${at}: at most one bright key`);
      assert.ok(seen.sideways <= 1, `${at}: nothing scrolls sideways`);
      assert.ok(seen.top >= 0 && seen.bottom >= -1, `${at}: it fits`);
      if (width < 600) assert.ok(Math.abs(seen.left) < 1 && Math.abs(seen.right) < 1 && Math.abs(seen.bottom) < 1, `${at}: it comes from the bottom`);
    }
    await page.close();
  }
  for (const name of ["switch-account", "delete-track", "rename"]) {
    const page = await open(name, { theme: "void" });
    if (shots) await page.screenshot({ path: join(shots, `${name}-1440-dark-void.png`) });
    await page.close();
  }

  if (!onlyPictures) {
    for (const name of WINDOWS.filter((one) => !OPENS[one] && one !== "two-windows")) {
      const page = await open(name);
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await page.locator("[data-opener]").press("Enter");
      await page.getByRole("dialog").waitFor();
      for (let i = 0; i < 12; i += 1) {
        await page.keyboard.press("Tab");
        assert.ok(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))), `${name}: Tab stays in the window`);
      }
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await page.waitForFunction(() => document.activeElement?.hasAttribute("data-opener")).catch(() => assert.fail(`${name}: the key that opened it has the keyboard again`));
      await page.close();
    }
    const two = await open("two-windows");
    assert.equal(await two.getByRole("dialog").count(), 2);
    await two.keyboard.press("Escape");
    assert.equal(await two.getByRole("dialog").count(), 1, "Escape closes the upper window alone");
    await two.keyboard.press("Escape");
    assert.equal(await two.getByRole("dialog").count(), 0);
    await two.close();
    for (const [name, says] of Object.entries(OPENS)) {
      const page = await open(name);
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "detached" });
      await page.waitForFunction(() => document.activeElement !== document.body);
      assert.match(await page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent ?? ""), new RegExp(says), `${name}: focus goes back`);
      await page.close();
    }
    const calm = await open("switch-account");
    await calm.emulateMedia({ reducedMotion: "reduce" });
    assert.equal(await calm.getByRole("dialog").evaluate((panel) => getComputedStyle(panel).animationName), "none");
    await calm.close();
  }
  console.log("dialog windows: passed");
} finally {
  await browser?.close();
  if (!built) await rm(out, { recursive: true, force: true });
}
