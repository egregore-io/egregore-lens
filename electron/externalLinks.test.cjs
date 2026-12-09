"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  externalUrl,
  externalLinkWindowOpenHandler,
  installExternalLinkHandler,
} = require("./externalLinks.cjs");

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("http(s) window.open goes to the system browser and never opens an app window", async () => {
  const opened = [];
  const handler = externalLinkWindowOpenHandler((href) => opened.push(href));

  assert.deepEqual(handler({ url: "https://example.com/docs?q=1" }), { action: "deny" });
  assert.deepEqual(handler({ url: "http://example.com" }), { action: "deny" });
  await flush();

  assert.deepEqual(opened, ["https://example.com/docs?q=1", "http://example.com/"]);
});

test("non-http(s) and malformed URLs are refused without opening anything", async () => {
  const opened = [];
  const logs = [];
  const handler = externalLinkWindowOpenHandler((href) => opened.push(href), (line) => logs.push(line));

  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "lens://x", "not a url", ""]) {
    assert.deepEqual(handler({ url }), { action: "deny" });
  }
  await flush();

  assert.deepEqual(opened, []);
  assert.equal(logs.length, 5);
  assert.equal(externalUrl("mailto:a@b.c"), null);
});

test("a failing system open is logged, not thrown into the renderer", async () => {
  const logs = [];
  const handler = externalLinkWindowOpenHandler(
    () => Promise.reject(new Error("no browser")),
    (line) => logs.push(line),
  );

  assert.deepEqual(handler({ url: "https://example.com" }), { action: "deny" });
  await flush();
  await flush();

  assert.deepEqual(logs, ["[lens:open-external] no browser"]);
});

test("install routes window.open through the shared system-browser opener", async () => {
  let installed;
  const win = { webContents: { setWindowOpenHandler: (fn) => (installed = fn) } };
  const shell = { openExternal: async () => { throw new Error("must use the shared opener"); } };
  const opened = [];
  installExternalLinkHandler(win, shell, () => {}, async (href, passedShell) => {
    assert.equal(passedShell, shell);
    opened.push(href);
  });

  assert.deepEqual(installed({ url: "https://example.com" }), { action: "deny" });
  await flush();

  assert.deepEqual(opened, ["https://example.com/"]);
});

test("by default install uses openExternalWebUrl (the lens:open-external path)", () => {
  const source = require("node:fs").readFileSync(require.resolve("./externalLinks.cjs"), "utf8");
  assert.match(source, /require\("\.\/openExternal\.cjs"\)/);
  assert.match(source, /openExternal = openExternalWebUrl/);
});

test("a window without setWindowOpenHandler is left alone", () => {
  assert.doesNotThrow(() => installExternalLinkHandler({ webContents: {} }, {}, () => {}));
});

test("will-navigate and main-frame will-frame-navigate block local file / non-entry reloads and route external web URLs", async () => {
  const { EventEmitter } = require("node:events");
  const webContents = new EventEmitter();
  webContents.setWindowOpenHandler = () => {};
  const win = { webContents };
  const opened = [];
  const logs = [];
  const appEntry = { devUrl: "http://localhost:1421" };

  installExternalLinkHandler(
    win,
    {},
    (line) => logs.push(line),
    async (href) => opened.push(href),
    { appEntry },
  );

  const emitNav = (eventName, url, isMainFrame = true) => {
    const event = {
      url,
      isMainFrame,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    if (eventName === "will-navigate") {
      webContents.emit("will-navigate", event, url, false, isMainFrame);
    } else {
      webContents.emit("will-frame-navigate", event);
    }
    return event;
  };

  // Same-origin /home/... path (T-1101 reload repro) must be prevented and NOT opened externally
  const localSameOrigin = emitNav("will-navigate", "http://localhost:1421/home/developer/repo/tickets.md");
  assert.equal(localSameOrigin.defaultPrevented, true);

  // file:/// URL must be prevented and NOT opened externally
  const fileNav = emitNav("will-navigate", "file:///home/developer/repo/tickets.md");
  assert.equal(fileNav.defaultPrevented, true);

  // Main-frame will-frame-navigate must also prevent local file / non-entry reloads
  const frameLocalNav = emitNav("will-frame-navigate", "http://localhost:1421/home/developer/repo/tickets.md", true);
  assert.equal(frameLocalNav.defaultPrevented, true);

  // Subframe will-frame-navigate should NOT be blocked by the main-window navigation guard
  const subframeNav = emitNav("will-frame-navigate", "https://example.com/embed", false);
  assert.equal(subframeNav.defaultPrevented, false);

  // External https:// main-frame navigation must be prevented and routed to system browser
  const extNav = emitNav("will-navigate", "https://example.com/docs");
  assert.equal(extNav.defaultPrevented, true);
  await flush();
  assert.deepEqual(opened, ["https://example.com/docs"]);

  // Pinned dev entry URL (including query and hash) must be allowed
  assert.equal(emitNav("will-navigate", "http://localhost:1421/").defaultPrevented, false);
  assert.equal(emitNav("will-navigate", "http://localhost:1421/?legacyChat=1#contents").defaultPrevented, false);
});

test("packaged entry navigation guard allows dist/index.html and blocks file:///home/.../tickets.md", () => {
  const { EventEmitter } = require("node:events");
  const path = require("node:path");
  const { pathToFileURL } = require("node:url");
  const webContents = new EventEmitter();
  webContents.setWindowOpenHandler = () => {};
  const packagedEntry = path.resolve("/app/dist/index.html");
  const appEntry = { packagedEntry };

  installExternalLinkHandler({ webContents }, {}, () => {}, async () => {}, { appEntry });

  const emitNav = (url) => {
    const event = {
      url,
      isMainFrame: true,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    webContents.emit("will-navigate", event, url, false, true);
    return event;
  };

  assert.equal(emitNav(pathToFileURL(packagedEntry).href).defaultPrevented, false);
  assert.equal(emitNav(`${pathToFileURL(packagedEntry).href}?legacyChat=1#section`).defaultPrevented, false);
  assert.equal(emitNav("file:///home/developer/repo/tickets.md").defaultPrevented, true);
});
