const { app, BrowserWindow, session } = require("electron");
const assert = require("node:assert/strict");
const { mkdtemp, writeFile, rm, realpath } = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { installMockupHost, MOCKUP_PARTITION } = require("./mockupHost.cjs");
const { createMockupPicking } = require("./mockupPicker.cjs");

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
        // Element picking: an isolated-world script outlines and reports the clicked element by its
        // review key, with the page's own scripts still off.
        const picks = [];
        const sizes = [];
        const picking = createMockupPicking({ randomNonce: () => "n1" });
        const onReport = (report) => (report.type === "pick" ? picks : sizes).push(report);
        assert.equal(await picking.set(win.webContents, false, onReport), true);
        for (let i = 0; i < 20 && !sizes.length; i += 1) await wait(50);
        assert.ok(sizes.length >= 1 && sizes[0].width > 0 && sizes[0].height > 0, "the page reports its size");
        assert.equal(await picking.set(win.webContents, true, onReport), true);
        const box = await win.webContents.executeJavaScriptInIsolatedWorld(1003, [
          { code: "(() => { const r = document.querySelector('h1').getBoundingClientRect(); return {x: r.left + 5, y: r.top + 5}; })()" },
        ]);
        for (const type of ["mouseMove", "mouseDown", "mouseUp"])
          win.webContents.sendInputEvent({ type, x: Math.round(box.x), y: Math.round(box.y), button: "left", clickCount: 1 });
        for (let i = 0; i < 20 && !picks.length; i += 1) await wait(50);
        assert.equal(picks.length, 1, "one pick reported");
        assert.equal(picks[0].key, "element:0", "the h1 is the body's first child");
        assert.equal(picks[0].label, "h1");
        assert.equal(picks[0].quote, "Mock-up");
        const outlines = await win.webContents.executeJavaScriptInIsolatedWorld(1003, [
          { code: "document.body.querySelectorAll('div').length" },
        ]);
        assert.equal(outlines, 0, "the outline stays outside <body>");
        const before = picks.length;
        await picking.set(win.webContents, false, onReport);
        for (const type of ["mouseDown", "mouseUp"])
          win.webContents.sendInputEvent({ type, x: Math.round(box.x), y: Math.round(box.y), button: "left", clickCount: 1 });
        await wait(300);
        assert.equal(picks.length, before, "no picks once picking is off");
        assert.equal((await read()).title, "start", "still no page script ran");
        win.destroy();
        mockups.host.closeOwner(1);
        assert.equal(mockups.host.size(), 0);
        console.log("PASS mock-up host: styles load, no scripts, no navigation, no network, size reports, element picking");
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
