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
