const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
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
  const sampleFor = {
    linux: { input: "/tmp/2026-12-06-bob-night.md", expected: "/tmp/2026-12-06-bob-night.md" },
    darwin: { input: "/tmp/2026-12-06-bob-night.md", expected: "/tmp/2026-12-06-bob-night.md" },
    win32: { input: "C:\\Users\\operator\\2026-12-06-bob-night.md", expected: "C:\\Users\\operator\\2026-12-06-bob-night.md" },
  };
  for (const platform of ["linux", "darwin", "win32"]) {
    const opened = [];
    const logs = [];
    const shell = { openPath: async (target) => { opened.push(target); return ""; } };
    const log = (line, isError) => logs.push({ line, isError });
    const sample = sampleFor[platform];

    const res = await openExternalPath(sample.input, shell, {
      platform,
      realpathSync: (p) => p,
      log,
    });
    assert.deepEqual(res, { ok: true, path: sample.expected });
    assert.deepEqual(opened, [sample.expected]);
    assert.ok(logs.some((entry) => !entry.isError && new RegExp(`\\[lens:open-path\\] opened \\(${platform}\\)`).test(entry.line)));
  }
});

test("openExternalPath resolves symlink/.. against the filesystem for raw, file:// URL, and ~/ paths without hitting lexical decoys (R4)", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-openpath-r4-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repoDir = path.join(root, "repo");
  const outsideDir = path.join(root, "outside");
  const outsideSubdir = path.join(outsideDir, "subdir");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(outsideSubdir, { recursive: true });

  const decoy = path.join(repoDir, "report.md");
  const intended = path.join(outsideDir, "report.md");
  const intendedSpaced = path.join(outsideDir, "my report.md");
  fs.writeFileSync(decoy, "DECOY", "utf8");
  fs.writeFileSync(intended, "INTENDED", "utf8");
  fs.writeFileSync(intendedSpaced, "INTENDED SPACED", "utf8");
  fs.symlinkSync(outsideSubdir, path.join(repoDir, "link"));

  const opened = [];
  const shell = { openPath: async (target) => { opened.push(target); return ""; } };
  const log = () => {};

  const rawPath = `${repoDir}/link/../report.md`;
  const fileUrl = `file://${repoDir}/link/../report.md`;
  const spacedFileUrl = `file://${repoDir}/link/../my%20report.md`;
  const tildePath = "~/link/../report.md";

  const r1 = await openExternalPath(rawPath, shell, { platform: "linux", log });
  const r2 = await openExternalPath(fileUrl, shell, { platform: "linux", log });
  const r3 = await openExternalPath(spacedFileUrl, shell, { platform: "linux", log });
  const r4 = await openExternalPath(tildePath, shell, {
    platform: "linux",
    homedir: () => repoDir,
    log,
  });

  assert.equal(r1.path, intended);
  assert.equal(r2.path, intended);
  assert.equal(r3.path, intendedSpaced);
  assert.equal(r4.path, intended);
  assert.deepEqual(opened, [intended, intended, intendedSpaced, intended]);
  assert.ok(!opened.includes(decoy), "decoy file must never be opened");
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
    realpathSync: (p) => p,
    log,
  });
  await openExternalPath("file:///tmp/from-url.md", shell, {
    platform: "linux",
    realpathSync: (p) => p,
    log,
  });
  assert.deepEqual(opened, [
    "/home/operator/notes/readme.md",
    "/tmp/from-url.md",
  ]);

  for (const bad of ["", "https://example.com", "http://localhost:3000", "javascript:alert(1)"]) {
    await assert.rejects(openExternalPath(bad, shell, { platform: "linux", log }));
  }

  await assert.rejects(
    openExternalPath("/tmp/missing.md", shell, { platform: "linux", realpathSync: (p) => p, log }),
    /No application knows how to open this file/,
  );
  assert.ok(logs.some((entry) => entry.isError && /No application knows how to open this file/.test(entry.line)));
});
