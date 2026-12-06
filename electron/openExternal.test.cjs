const assert = require("node:assert/strict");
const path = require("node:path");
const { test } = require("node:test");
const { openExternalWebUrl, openExternalPath } = require("./openExternal.cjs");

test("openExternalWebUrl routes http(s) URLs to shell.openExternal across Linux, macOS, and Windows and logs outcomes", async () => {
  for (const platform of ["linux", "darwin", "win32"]) {
    const opened = [];
    const logs = [];
    const shell = { openExternal: async (url) => { opened.push(url); } };
    const log = (line, isError) => logs.push({ line, isError });

    await openExternalWebUrl("https://example.com/search?a=one&b=two#part", shell, { platform, log });
    await openExternalWebUrl("http://localhost:8080/example", shell, { platform, log });

    assert.deepEqual(opened, [
      "https://example.com/search?a=one&b=two#part",
      "http://localhost:8080/example",
    ]);
    assert.equal(logs.length, 2);
    assert.equal(logs[0].isError, false);
    assert.match(logs[0].line, new RegExp(`\\[lens:open-external\\] opened \\(${platform}\\) https://example\\.com/search`));
  }
});

test("openExternalWebUrl refuses non-http(s) and malformed URLs on every platform and logs the refusal", async () => {
  for (const platform of ["linux", "darwin", "win32"]) {
    const opened = [];
    const logs = [];
    const shell = { openExternal: async (url) => { opened.push(url); } };
    const log = (line, isError) => logs.push({ line, isError });

    for (const url of ["file:///tmp/page.md", "javascript:alert(1)", "mailto:a@example.com", "--help", ""]) {
      await assert.rejects(openExternalWebUrl(url, shell, { platform, log }));
    }
    assert.deepEqual(opened, []);
    assert.equal(logs.length, 5);
    assert.ok(logs.every((entry) => entry.isError === true));
  }
});

test("openExternalWebUrl logs and rethrows real shell.openExternal errors", async () => {
  const logs = [];
  const shell = { openExternal: async () => { throw new Error("no default browser registered"); } };
  await assert.rejects(
    openExternalWebUrl("https://example.com", shell, {
      platform: "linux",
      log: (line, isError) => logs.push({ line, isError }),
    }),
    /no default browser registered/,
  );
  assert.equal(logs.length, 1);
  assert.equal(logs[0].isError, true);
  assert.match(logs[0].line, /\[lens:open-external\] failed \(linux\) https:\/\/example\.com\/: no default browser registered/);
});

test("openExternalPath opens local files via shell.openPath across Linux, macOS, and Windows and logs success", async () => {
  for (const platform of ["linux", "darwin", "win32"]) {
    const opened = [];
    const logs = [];
    const shell = { openPath: async (target) => { opened.push(target); return ""; } };
    const log = (line, isError) => logs.push({ line, isError });

    const res = await openExternalPath("/tmp/2026-12-06-bob-night.md", shell, { platform, log });
    assert.deepEqual(res, { ok: true, path: path.resolve("/tmp/2026-12-06-bob-night.md") });
    assert.deepEqual(opened, [path.resolve("/tmp/2026-12-06-bob-night.md")]);
    assert.ok(logs.some((entry) => !entry.isError && new RegExp(`\\[lens:open-path\\] opened \\(${platform}\\)`).test(entry.line)));
  }
});

test("openExternalPath on Linux settles cleanly when shell.openPath stays pending while a foreground app runs, and still logs late errors", async () => {
  const logs = [];
  let resolveOpenPath;
  const shell = {
    openPath: () => new Promise((resolve) => { resolveOpenPath = resolve; }),
  };
  const res = await openExternalPath("/tmp/stay-open.md", shell, {
    platform: "linux",
    linuxSettleMs: 25,
    log: (line, isError) => logs.push({ line, isError }),
  });
  assert.deepEqual(res, { ok: true, path: path.resolve("/tmp/stay-open.md") });
  assert.ok(logs.some((entry) => !entry.isError && /\[lens:open-path\] opened \(linux\)/.test(entry.line)));

  // A late OS error after the app was launched is still logged without unhandled rejection.
  resolveOpenPath("late opener failure");
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(logs.some((entry) => entry.isError && /late opener failure/.test(entry.line)));
});

test("openExternalPath expands ~/ paths and file:// URLs, refuses web schemes, and surfaces OS errors", async () => {
  const opened = [];
  const logs = [];
  const shell = {
    openPath: async (target) => {
      opened.push(target);
      if (target.endsWith("missing.md")) return "No application knows how to open this file";
      return "";
    },
  };
  const log = (line, isError) => logs.push({ line, isError });

  await openExternalPath("~/notes/readme.md", shell, {
    platform: "linux",
    homedir: () => "/home/operator",
    log,
  });
  await openExternalPath("file:///tmp/from-url.md", shell, { platform: "linux", log });
  assert.deepEqual(opened, [
    path.resolve("/home/operator/notes/readme.md"),
    path.resolve("/tmp/from-url.md"),
  ]);

  for (const bad of ["", "https://example.com", "http://localhost:3000", "javascript:alert(1)"]) {
    await assert.rejects(openExternalPath(bad, shell, { platform: "linux", log }));
  }

  await assert.rejects(
    openExternalPath("/tmp/missing.md", shell, { platform: "linux", log }),
    /No application knows how to open this file/,
  );
  assert.ok(logs.some((entry) => entry.isError && /No application knows how to open this file/.test(entry.line)));
});
