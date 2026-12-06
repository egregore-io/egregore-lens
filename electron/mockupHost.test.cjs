const { app, BrowserWindow, session } = require("electron");
const assert = require("node:assert/strict");
const { mkdtemp, writeFile, rm, realpath } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { installMockupHost, MOCKUP_PARTITION } = require("./mockupHost.cjs");

// Run under a disposable X display: electron electron/mockupHost.test.cjs
if (!process.versions.electron) {
  const { test } = require("node:test");
  const { execFile } = require("node:child_process");
  const { promisify } = require("node:util");
  test("Lens serves a mock-up in-process: styles load, scripts and navigation do not", async () => {
    const profile = await mkdtemp(path.join(os.tmpdir(), "lens-mockup-electron-"));
    try {
      const executable = require("electron");
      const headless = process.platform === "linux" && !process.env.DISPLAY;
      const { stdout } = await promisify(execFile)(
        headless ? "xvfb-run" : executable,
        [...(headless ? ["-a", executable] : []), "--use-gl=angle", "--use-angle=swiftshader", __filename],
        { env: { ...process.env, XDG_CONFIG_HOME: profile }, timeout: 40000 },
      );
      assert.match(stdout, /PASS mock-up host/);
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  });
} else {
  app.on("window-all-closed", () => {});
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  app
    .whenReady()
    .then(async () => {
      const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "topic-mockups-")));
      try {
        await writeFile(path.join(base, "style.css"), "h1 {margin-left: 80px}");
        await writeFile(path.join(base, "app.js"), "document.title = 'external ran'");
        await writeFile(
          path.join(base, "page.html"),
          '<title>start</title><link rel="stylesheet" href="./style.css"><h1>Mock-up</h1>' +
            '<script>document.title = "inline ran"</script><script src="./app.js"></script>',
        );
        const mockups = installMockupHost(session);
        const { url } = mockups.host.open({ root: base, file: path.join(base, "page.html"), owner: 1 });
        const win = new BrowserWindow({
          show: false,
          webPreferences: { partition: MOCKUP_PARTITION, sandbox: true, contextIsolation: true },
        });
        assert.equal(mockups.guardGuest(win.webContents), true);
        await win.loadURL(url);
        const read = () =>
          win.webContents.executeJavaScriptInIsolatedWorld(1003, [
            {
              code: "({title: document.title, margin: getComputedStyle(document.querySelector('h1')).marginLeft, href: location.href})",
            },
          ]);
        const first = await read();
        assert.equal(first.title, "start", "no script of the mock-up ran");
        assert.equal(first.margin, "80px", "the mock-up's own stylesheet loaded");
        await win.webContents.executeJavaScriptInIsolatedWorld(1003, [
          { code: "location.href = 'https://example.com/'; 0" },
        ]);
        await wait(300);
        assert.equal((await read()).href, url, "navigation away was blocked");
        const blocked = await win.webContents.executeJavaScriptInIsolatedWorld(1003, [
          { code: "fetch('https://example.com/').then(() => 'reached', () => 'blocked')" },
        ]);
        assert.equal(blocked, "blocked", "no network outside the host");
        win.destroy();
        mockups.host.closeOwner(1);
        assert.equal(mockups.host.size(), 0);
        console.log("PASS mock-up host: styles load, no scripts, no navigation, no network");
      } finally {
        await rm(base, { recursive: true, force: true });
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
