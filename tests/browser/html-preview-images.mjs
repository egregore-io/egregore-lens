// Real Chromium verification for T-145 ("HTML file preview does not load relative images"):
// Mounts the real FileViewer against a real createArtifactServerRegistry HTTP server in
// Playwright Chromium and verifies:
//   1. Relative .png, .gif, .svg images inside projectRoot load (naturalWidth > 0).
//   2. Escaping ../outside.png, symlink-out escape-link.png, cross-root symlink, and file:///...
//      are refused (naturalWidth === 0).
//   3. <script> inside the HTML does NOT execute (sandbox="" stays empty).
//
// Run: node tests/browser/html-preview-images.mjs
import assert from "node:assert/strict";
import http from "node:http";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const require = createRequire(import.meta.url);
const { createArtifactServerRegistry } = require("../../electron/artifactServer.cjs");

const root = fileURLToPath(new URL("../../", import.meta.url));
const fixture = join(root, "tests/browser/fixtures/html-preview-images");
const out = await mkdtemp(join(tmpdir(), "lens-html-preview-build-"));
const workspace = await mkdtemp(join(tmpdir(), "lens-html-preview-fs-"));

const ARTIFACT_PORT = 17742;
const ARTIFACT_ORIGIN = `http://127.0.0.1:${ARTIFACT_PORT}`;
const FIXTURE_PORT = 17743;
const ORIGIN = `http://127.0.0.1:${FIXTURE_PORT}`;
const REMOTE_PORT = 17744;
const REMOTE_ORIGIN = `http://127.0.0.1:${REMOTE_PORT}`;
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

// Valid 1x1 red PNG
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
// Valid 1x1 GIF89a
const GIF_1X1 = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);
// Valid 24x24 SVG
const SVG_24 = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#22aa66"/></svg>',
  "utf8",
);

const projectRoot = join(workspace, "project-a");
const otherProjectRoot = join(workspace, "project-b");
const docsDir = join(projectRoot, "docs");
const assetsDir = join(projectRoot, "assets");
const outsidePng = join(workspace, "outside.png");
const otherProjectPng = join(otherProjectRoot, "other.png");

await mkdir(docsDir, { recursive: true });
await mkdir(assetsDir, { recursive: true });
await mkdir(otherProjectRoot, { recursive: true });

await writeFile(join(docsDir, "local.png"), PNG_1X1);
await writeFile(join(docsDir, "anim.gif"), GIF_1X1);
await writeFile(join(assetsDir, "icon.svg"), SVG_24);
await writeFile(join(docsDir, ".secret.png"), PNG_1X1);
await writeFile(outsidePng, PNG_1X1);
await writeFile(otherProjectPng, PNG_1X1);
await symlink(outsidePng, join(docsDir, "escape-link.png"));
await symlink(otherProjectPng, join(docsDir, "other-project-link.png"));

const htmlPath = join(docsDir, "preview.html");
const htmlContents = `<!DOCTYPE html>
<html>
  <body>
    <h1>Preview</h1>
    <img id="ok-png" src="./local.png" alt="ok-png">
    <img id="ok-gif" src="anim.gif" alt="ok-gif">
    <img id="ok-svg" src="../assets/icon.svg" alt="ok-svg">
    <img id="bad-dotfile" src="./.secret.png" alt="bad-dotfile">
    <img id="bad-escape" src="../../outside.png" alt="bad-escape">
    <img id="bad-symlink" src="./escape-link.png" alt="bad-symlink">
    <img id="bad-cross-root" src="./other-project-link.png" alt="bad-cross-root">
    <img id="bad-file-uri" src="file://${outsidePng}" alt="bad-file-uri">
    <img id="remote-img" src="${REMOTE_ORIGIN}/remote.png" alt="remote-img">
    <script>
      window.__ran = true;
      document.body.setAttribute("data-script-ran", "yes");
    </script>
  </body>
</html>`;
await writeFile(htmlPath, htmlContents, "utf8");

const registry = createArtifactServerRegistry({ projectPort: ARTIFACT_PORT });
registry.registerRoot("project", projectRoot);
registry.registerRoot("project", otherProjectRoot);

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

let fixtureServer = null;
let remoteServer = null;
try {
  await registry.start("project");

  remoteServer = http.createServer((req, res) => {
    if (req.url === "/remote.png") {
      res.writeHead(200, { "content-type": "image/png", "content-length": PNG_1X1.length });
      res.end(PNG_1X1);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve, reject) => {
    remoteServer.once("error", reject);
    remoteServer.listen(REMOTE_PORT, "127.0.0.1", () => {
      remoteServer.off("error", reject);
      resolve();
    });
  });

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

  fixtureServer = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || "/", ORIGIN);
      const body = await readFile(join(out, decodeURIComponent(reqUrl.pathname)));
      res.writeHead(200, { "content-type": TYPES[extname(reqUrl.pathname)] ?? "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve, reject) => {
    fixtureServer.once("error", reject);
    fixtureServer.listen(FIXTURE_PORT, "127.0.0.1", () => {
      fixtureServer.off("error", reject);
      resolve();
    });
  });

  const browser = await chromium.launch({ headless: true, timeout: 20_000 });
  try {
    const page = await browser.newPage({ viewport: { width: 960, height: 900 } });
    page.setDefaultTimeout(10_000);

    await page.exposeFunction("__registerArtifactRoot", async (scope, rootPath) => {
      const registration = registry.registerRoot(scope, rootPath);
      await registry.start(scope);
      return registration;
    });

    await page.exposeFunction("__artifactUrlForPath", (scope, filePath, rootPath) => {
      return registry.urlForPath(scope, filePath, rootPath);
    });

    await page.addInitScript(
      ({ htmlPath: p, htmlContents: c, projectRoot: r }) => {
        window.__FIXTURE__ = { htmlPath: p, htmlContents: c, projectRoot: r };
        window.lensElectron = {
          registerArtifactRoot(scope, rootPath) {
            return window.__registerArtifactRoot(scope, rootPath);
          },
          artifactUrlForPath(scope, filePath, rootPath) {
            return window.__artifactUrlForPath(scope, filePath, rootPath);
          },
        };
      },
      { htmlPath, htmlContents, projectRoot },
    );

    const artifactResponses = [];
    page.on("response", (res) => {
      if (res.url().startsWith(ARTIFACT_ORIGIN)) {
        artifactResponses.push(`${res.status()} ${res.headers()["content-type"]} ${res.url()}`);
      }
    });
    page.on("requestfailed", (req) => {
      artifactResponses.push(`FAILED ${req.failure()?.errorText} ${req.url()}`);
    });

    await page.goto(`${ORIGIN}/index.html`);

    const iframeEl = page.locator("iframe.html-file-preview");
    await iframeEl.waitFor({ state: "visible" });

    // Wait for srcdoc to be populated after async artifact resolution.
    await page.waitForFunction(() => {
      const el = document.querySelector("iframe.html-file-preview");
      return Boolean(el && el.getAttribute("srcdoc"));
    });

    const sandboxAttr = await iframeEl.getAttribute("sandbox");
    check('iframe sandbox attribute stays empty ("")', () => {
      assert.equal(sandboxAttr, "");
    });

    const frame = page.frameLocator("iframe.html-file-preview");
    await frame.locator("h1").waitFor({ state: "visible" });

    // Wait until the 3 valid local images have loaded in Chromium.
    for (const id of ["ok-png", "ok-gif", "ok-svg"]) {
      await frame.locator(`#${id}`).waitFor({ state: "attached" });
    }
    const iframeHandle = await iframeEl.elementHandle();
    const contentFrame = await iframeHandle.contentFrame();
    assert.ok(contentFrame, "iframe contentFrame should be accessible via Playwright");

    try {
      await contentFrame.waitForFunction(() => {
        return ["ok-png", "ok-gif", "ok-svg"].every((id) => {
          const img = document.getElementById(id);
          return img && img.complete && img.naturalWidth > 0;
        });
      });
    } catch (err) {
      const diag = await contentFrame.evaluate(() =>
        ["ok-png", "ok-gif", "ok-svg"].map((id) => {
          const el = document.getElementById(id);
          return { id, src: el?.getAttribute("src"), complete: el?.complete, nw: el?.naturalWidth };
        }),
      );
      console.error("DIAG imgs:", JSON.stringify(diag, null, 2));
      console.error("DIAG net:", artifactResponses);
      throw err;
    }

    const report = await contentFrame.evaluate(() => {
      const imgInfo = (id) => {
        const el = document.getElementById(id);
        return {
          src: el?.getAttribute("src") ?? null,
          complete: el?.complete ?? false,
          naturalWidth: el?.naturalWidth ?? -1,
          naturalHeight: el?.naturalHeight ?? -1,
        };
      };
      return {
        okPng: imgInfo("ok-png"),
        okGif: imgInfo("ok-gif"),
        okSvg: imgInfo("ok-svg"),
        badDotfile: imgInfo("bad-dotfile"),
        badEscape: imgInfo("bad-escape"),
        badSymlink: imgInfo("bad-symlink"),
        badCrossRoot: imgInfo("bad-cross-root"),
        badFileUri: imgInfo("bad-file-uri"),
        remoteImg: imgInfo("remote-img"),
        scriptRanAttr: document.body.getAttribute("data-script-ran"),
        windowRan: window.__ran ?? null,
      };
    });

    const dotfileHttpRes = await fetch(
      `${ARTIFACT_ORIGIN}/files/${encodeURIComponent(join(docsDir, ".secret.png"))}?root=${encodeURIComponent(projectRoot)}`,
    );

    check("local relative .png loads (naturalWidth > 0)", () => {
      assert.ok(report.okPng.naturalWidth > 0, JSON.stringify(report.okPng));
    });
    check("local relative .gif loads (naturalWidth > 0)", () => {
      assert.ok(report.okGif.naturalWidth > 0, JSON.stringify(report.okGif));
    });
    check("local relative .svg loads (naturalWidth > 0)", () => {
      assert.ok(report.okSvg.naturalWidth > 0, JSON.stringify(report.okSvg));
    });
    check("dotfile ./.secret.png is refused (naturalWidth === 0, HTTP 403)", () => {
      assert.equal(report.badDotfile.naturalWidth, 0, JSON.stringify(report.badDotfile));
      assert.equal(report.badDotfile.src, null);
      assert.equal(dotfileHttpRes.status, 403);
    });
    check("escaping ../../outside.png is refused (naturalWidth === 0)", () => {
      assert.equal(report.badEscape.naturalWidth, 0, JSON.stringify(report.badEscape));
      assert.equal(report.badEscape.src, null);
    });
    check("symlink-out escape-link.png is refused (naturalWidth === 0)", () => {
      assert.equal(report.badSymlink.naturalWidth, 0, JSON.stringify(report.badSymlink));
      assert.equal(report.badSymlink.src, null);
    });
    check("cross-root symlink other-project-link.png is refused (naturalWidth === 0)", () => {
      assert.equal(report.badCrossRoot.naturalWidth, 0, JSON.stringify(report.badCrossRoot));
      assert.equal(report.badCrossRoot.src, null);
    });
    check("file:///... image is refused (naturalWidth === 0)", () => {
      assert.equal(report.badFileUri.naturalWidth, 0, JSON.stringify(report.badFileUri));
      assert.equal(report.badFileUri.src, null);
    });
    check("remote http:// image is blocked by default (naturalWidth === 0)", () => {
      assert.equal(report.remoteImg.naturalWidth, 0, JSON.stringify(report.remoteImg));
      assert.equal(report.remoteImg.src, null);
    });
    check("script inside HTML does NOT execute (sandbox='')", () => {
      assert.equal(report.scriptRanAttr, null);
      assert.equal(report.windowRan, null);
    });

    // Click "Allow for this file" and verify remote image loads while script still never runs.
    const remoteBar = page.locator(".file-html-remote-bar");
    await remoteBar.waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Allow for this file" }).click();

    await page.waitForFunction((remoteOrigin) => {
      const el = document.querySelector("iframe.html-file-preview");
      return Boolean(el && (el.getAttribute("srcdoc") || "").includes(remoteOrigin));
    }, REMOTE_ORIGIN);

    const allowedFrame = await (await iframeEl.elementHandle()).contentFrame();
    await allowedFrame.waitForFunction(() => {
      const img = document.getElementById("remote-img");
      return Boolean(img && img.complete && img.naturalWidth > 0);
    });

    const allowedReport = await allowedFrame.evaluate(() => {
      const el = document.getElementById("remote-img");
      return {
        src: el?.getAttribute("src") ?? null,
        naturalWidth: el?.naturalWidth ?? -1,
        scriptRanAttr: document.body.getAttribute("data-script-ran"),
        windowRan: window.__ran ?? null,
      };
    });

    check("remote http:// image loads after clicking Allow for this file (naturalWidth > 0)", () => {
      assert.ok(allowedReport.naturalWidth > 0, JSON.stringify(allowedReport));
    });
    check("script STILL does NOT execute after allowing remote images", () => {
      assert.equal(allowedReport.scriptRanAttr, null);
      assert.equal(allowedReport.windowRan, null);
    });
  } finally {
    await browser.close();
  }
} finally {
  if (remoteServer) {
    await new Promise((resolve) => remoteServer.close(resolve));
  }
  if (fixtureServer) {
    await new Promise((resolve) => fixtureServer.close(resolve));
  }
  await registry.stop("project");
  await rm(out, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`FAIL (${failures.length}/${cases}):\n  - ${failures.join("\n  - ")}`);
  process.exit(1);
}
console.log(`PASS (${cases}/${cases} HTML preview image checks in real Chromium)`);
