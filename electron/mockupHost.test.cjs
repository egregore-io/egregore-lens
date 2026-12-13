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
  test("Lens serves a mock-up in-process: styles and scripts load, navigation and network do not", async () => {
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
        // The page's own scripts: one tries the network and navigation, one swallows clicks.
        await writeFile(
          path.join(base, "page.html"),
          '<title>start</title><link rel="stylesheet" href="./style.css"><h1>Mock-up</h1><input id="field">' +
            '<script>alert("blocked"); document.title = "inline ran";' +
            "fetch('https://example.com/').then(() => { document.documentElement.dataset.net = 'reached'; }, () => { document.documentElement.dataset.net = 'blocked'; });" +
            "setTimeout(() => { location.href = 'https://example.com/'; }, 50);" +
            "document.addEventListener('pointerdown', () => { document.documentElement.dataset.pointerdown = 'fired'; }, true);" +
            "document.addEventListener('mousedown', () => { document.documentElement.dataset.mousedown = 'fired'; }, true);" +
            "document.addEventListener('click', (e) => { e.stopImmediatePropagation(); document.title = 'page click'; }, true);" +
            '</script><script src="./app.js"></script>',
        );
        const mockups = installMockupHost(session);
        const { url } = mockups.host.open({ root: base, file: path.join(base, "page.html"), owner: 1 });
        const win = new BrowserWindow({
          show: false,
          webPreferences: { partition: MOCKUP_PARTITION, sandbox: true, contextIsolation: true, disableDialogs: true },
        });
        assert.equal(mockups.guardGuest(win.webContents), true);
        await win.loadURL(url);
        const read = () =>
          win.webContents.executeJavaScriptInIsolatedWorld(1003, [
            {
              code: "({title: document.title, margin: getComputedStyle(document.querySelector('h1')).marginLeft, href: location.href, net: document.documentElement.dataset.net, pointerdown: document.documentElement.dataset.pointerdown, mousedown: document.documentElement.dataset.mousedown, focused: document.activeElement?.id || ''})",
            },
          ]);
        await wait(300);
        const first = await read();
        assert.equal(first.title, "external ran", "the mock-up's own inline and file scripts ran");
        assert.equal(first.margin, "80px", "the mock-up's own stylesheet loaded");
        assert.equal(first.net, "blocked", "the page's own fetch reached nothing");
        assert.equal(first.href, url, "the page's own navigation away was blocked");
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
        // review key, even with the page's own scripts on.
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
        const whilePicking = await read();
        assert.equal(whilePicking.title, "external ran", "while picking, the page's own click handler never fired");
        assert.equal(whilePicking.pointerdown, undefined, "while picking, pointerdown never reached the page");
        assert.equal(whilePicking.mousedown, undefined, "while picking, mousedown never reached the page");
        assert.equal(whilePicking.focused, "", "while picking, clicking did not move focus");
        const fieldBox = await win.webContents.executeJavaScriptInIsolatedWorld(1003, [
          { code: "(() => { const r = document.querySelector('#field').getBoundingClientRect(); return {x: r.left + 5, y: r.top + 5}; })()" },
        ]);
        for (const type of ["mouseMove", "mouseDown", "mouseUp"])
          win.webContents.sendInputEvent({ type, x: Math.round(fieldBox.x), y: Math.round(fieldBox.y), button: "left", clickCount: 1 });
        for (let i = 0; i < 20 && picks.length < 2; i += 1) await wait(50);
        assert.equal(picks.length, 2, "second pick reported for #field");
        assert.equal(picks[1].key, "element:1", "the input is the body's second child");
        const afterFieldPick = await read();
        assert.equal(afterFieldPick.title, "external ran", "while picking #field, click never reached the page");
        assert.equal(afterFieldPick.pointerdown, undefined, "while picking #field, pointerdown never reached the page");
        assert.equal(afterFieldPick.mousedown, undefined, "while picking #field, mousedown never reached the page");
        assert.equal(afterFieldPick.focused, "", "while picking, clicking #field did not focus it");
        const before = picks.length;
        await picking.set(win.webContents, false, onReport);
        for (const type of ["mouseDown", "mouseUp"])
          win.webContents.sendInputEvent({ type, x: Math.round(box.x), y: Math.round(box.y), button: "left", clickCount: 1 });
        await wait(300);
        assert.equal(picks.length, before, "no picks once picking is off");
        const afterPickingOff = await read();
        assert.equal(afterPickingOff.title, "page click", "with picking off, the page gets its own clicks");
        assert.equal(afterPickingOff.pointerdown, "fired", "with picking off, pointerdown reaches the page");
        assert.equal(afterPickingOff.mousedown, "fired", "with picking off, mousedown reaches the page");
        // A dock resize reflows the guest without a new pick. A selected element
        // may be deep inside a mock-up's own scroll container.
        const run = code => win.webContents.executeJavaScriptInIsolatedWorld(1003, [{ code }]);
        await run(`document.body.innerHTML =
          '<section style="height:200px;overflow:auto"><div style="height:800px"></div>' +
          '<p style="margin:0;width:100px;height:20px">Chosen</p><div style="height:800px"></div></section>'`);
        const key = "element:0.1";
        const reports = [];
        const onAnchors = report => {
          if (report.type === "anchors") reports.push(report.anchors[0].rect);
        };
        const until = async predicate => {
          for (let i = 0; i < 40 && !predicate(); i++) await wait(50);
          assert.ok(predicate(), "expected updated guest geometry");
        };
        await picking.set(win.webContents, false, onAnchors, [{ key, quote: "Chosen" }], key);
        await until(() => reports.at(-1));
        assert.equal(await run('document.querySelector("section").scrollTop'), 710);
        const oldWidth = reports.at(-1)[2];
        win.setContentSize(400, 600);
        await until(() => reports.at(-1)?.[2] > oldWidth);
        await run('document.querySelector("p").remove()');
        await until(() => reports.at(-1) === null);
        win.destroy();
        mockups.host.closeOwner(1);
        assert.equal(mockups.host.size(), 0);
        console.log("PASS mock-up host: styles and scripts load, no navigation, no network, size reports, element picking");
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
