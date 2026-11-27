const { app } = require("electron");
const assert = require("node:assert/strict");
const { mkdtemp, writeFile, rm } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  captureReviewHtml,
  getReviewRendition,
  authorizedReviewRoot,
} = require("./reviewHtmlCapture.cjs");

// Run under a disposable X display: electron electron/reviewHtmlCapture.test.cjs
if (!process.versions.electron) {
  const { test } = require("node:test");
  const { execFile } = require("node:child_process");
  const { promisify } = require("node:util");
  test("isolated renderer freezes a scripted HTML review", async () => {
    const profile = await mkdtemp(
      path.join(os.tmpdir(), "lens-review-electron-"),
    );
    try {
      const executable = require("electron");
      const headless = process.platform === "linux" && !process.env.DISPLAY;
      const { stdout } = await promisify(execFile)(
        headless ? "xvfb-run" : executable,
        [
          ...(headless ? ["-a", executable] : []),
          "--use-gl=angle",
          "--use-angle=swiftshader",
          __filename,
        ],
        { env: { ...process.env, XDG_CONFIG_HOME: profile }, timeout: 40000 },
      );
      assert.match(stdout, /PASS isolated HTML rendition/);
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });
} else {
  app.on("window-all-closed", () => {});
  app
    .whenReady()
    .then(async () => {
      const folder = await mkdtemp(
        path.join(os.tmpdir(), "review-html-fixture-"),
      );
      try {
        const filePath = path.join(folder, "index.html");
        await writeFile(
          path.join(folder, "style.css"),
          "h1 {margin-left: 80px}",
        );
        await writeFile(
          path.join(folder, "mock.js"),
          "document.querySelector('main').innerHTML='<h1>Generated heading</h1>'",
        );
        const source =
          '<link rel="stylesheet" href="./style.css"><main></main><script src="./mock.js"></script><script>document.body.append(typeof require==="undefined" && !window.lensElectron ? "Isolated" : "Unexpected host API")</script>';
        await writeFile(filePath, source);
        const input = { filePath, root: folder, html: source, texts: {} };
        const shot = await captureReviewHtml(input);
        const hit = shot.targets.find((t) => t.quote === "Generated heading");
        assert.ok(
          hit && hit.x > 0.05 && hit.width > 0,
          "script-generated heading with local CSS available",
        );
        assert.ok(shot.targets.some((t) => t.quote === "Isolated"));
        const pixels = require("electron")
          .nativeImage.createFromDataURL(shot.image)
          .toBitmap();
        assert.ok(
          pixels.some((n, i) => i % 4 !== 3 && n < 30) &&
            pixels.some((n, i) => i % 4 !== 3 && n > 230),
          "capture contains ink and paper",
        );
        assert.ok(shot.image.startsWith("data:image/png;base64,"));
        const cache = path.join(folder, "renditions");
        const [cached, concurrent] = await Promise.all([
          getReviewRendition(cache, input),
          getReviewRendition(cache, input),
        ]);
        assert.equal(concurrent.image, cached.image);
        await writeFile(
          path.join(folder, "mock.js"),
          "document.querySelector('main').textContent='Changed outside'",
        );
        assert.deepEqual(await getReviewRendition(cache, input), cached);
        const changed = await getReviewRendition(cache, {
          ...input,
          html: source + "<!-- v2 -->",
        });
        assert.ok(changed.targets.some((t) => t.quote === "Changed outside"));
        assert.equal(
          await authorizedReviewRoot(filePath, [{ root: folder }]),
          folder,
        );
        assert.equal(
          await authorizedReviewRoot(filePath, [
            { root: path.join(folder, "other") },
          ]),
          null,
        );
        assert.equal(
          require("electron").BrowserWindow.getAllWindows().length,
          0,
        );
        console.log(
          "PASS isolated HTML rendition, local resources, edit and disposal",
        );
      } finally {
        await rm(folder, { recursive: true });
      }
    })
    .then(
      () => app.exit(0),
      (error) => {
        console.error(error);
        app.exit(1);
      },
    );
}
