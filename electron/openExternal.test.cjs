const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { browserOpener, openExternalWebUrl, openExternalPath } = require("./openExternal.cjs");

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
    // Only the site: an address can carry the state of a sign-in.
    assert.equal(logs[0].line, `[lens:open-external] opened (${platform}) https://example.com`);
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
  assert.match(logs[0].line, /\[lens:open-external\] failed \(linux\) https:\/\/example\.com: no default browser registered/);
});

test("the page of every sign-in reaches the person's browser whole, and the log only as its site", async () => {
  for (const url of ["https://claude.ai/oauth/authorize?state=private", "https://accounts.google.com/o/oauth2/v2/auth?state=private",
    "https://opencode.ai/auth#private", "http://127.0.0.1:1455/private"]) {
    for (const refusal of [null, `cannot open ${url}`]) {
      const opened = [], logs = [];
      const shell = { openExternal: async (address) => { opened.push(address); if (refusal) throw new Error(refusal); } };
      const open = openExternalWebUrl(url, shell, { platform: "linux", log: (line) => logs.push(line) });
      await (refusal ? assert.rejects(open, (error) => !/private/.test(String(error.stack) + error.cause)) : open);
      assert.deepEqual(opened, [url]);
      assert.equal(logs.length, 1);
      assert.doesNotMatch(logs[0], /private/);
    }
  }
  const logs = [];
  const shell = { openExternal: async () => assert.fail("opened") };
  for (const url of ["https://name:private@example.com/", "private not an address"])
    await assert.rejects(openExternalWebUrl(url, shell, { log: (line) => logs.push(line) }), (error) => !/private/.test(error.message));
  assert.doesNotMatch(logs.join("\n"), /private/);
});

test("on Linux a browser that keeps the opener waiting counts as open, and a late refusal is still logged", async () => {
  let refuse;
  const logs = [];
  const shell = { openExternal: () => new Promise((_, reject) => { refuse = reject; }) };
  await openExternalWebUrl("https://example.com/", shell, { platform: "linux", log: (line, isError) => logs.push([line, isError]), linuxSettleMs: 10 });
  assert.deepEqual(logs, [["[lens:open-external] opened (linux) https://example.com", false]]);
  refuse(new Error("gone"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(logs[1], ["[lens:open-external] failed (linux) https://example.com: gone", true]);
});

test("on Linux Lens hears whether a browser came, with a stand-in for the system's opener", { skip: process.platform === "win32" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-opener-"));
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; fs.rmSync(dir, { recursive: true, force: true }); });
  // Nothing but the stand-in can be found, so no real browser is ever opened.
  process.env.PATH = dir;
  const opener = browserOpener({ openExternal: () => assert.fail("asked Electron") }, "linux");
  const open = () => openExternalWebUrl("https://example.com/?state=private", opener, { platform: "linux", log: () => {} });
  const standIn = (script) => fs.writeFileSync(path.join(dir, "xdg-open"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  await assert.rejects(open(), /xdg-open: ENOENT/);
  standIn("exit 3");
  await assert.rejects(open(), /xdg-open ended with 3/);
  standIn("kill -TERM $$");
  await assert.rejects(open(), /xdg-open ended with SIGTERM/);
  standIn(`echo "$1" > ${dir}/got`);
  await open();
  assert.equal(fs.readFileSync(path.join(dir, "got"), "utf8").trim(), "https://example.com/?state=private");
  const shell = {};
  assert.equal(browserOpener(shell, "win32"), shell);
  assert.equal(browserOpener(shell, "darwin"), shell);
});

test("openExternalPath opens local files via shell.openPath across Linux, macOS, and Windows and logs success", async () => {
  const sampleFor = {
    linux: { input: "/tmp/2026-12-06-bot-night.md", expected: "/tmp/2026-12-06-bot-night.md" },
    darwin: { input: "/tmp/2026-12-06-bot-night.md", expected: "/tmp/2026-12-06-bot-night.md" },
    win32: { input: "C:\\Users\\operator\\2026-12-06-bot-night.md", expected: "C:\\Users\\operator\\2026-12-06-bot-night.md" },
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

test("openExternalPath resolves symlink/.. against the filesystem for raw, file:// URL, and ~/ paths without hitting lexical decoys", async (t) => {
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

  const firstResult = await openExternalPath(rawPath, shell, { platform: "linux", log });
  const secondResult = await openExternalPath(fileUrl, shell, { platform: "linux", log });
  const thirdResult = await openExternalPath(spacedFileUrl, shell, { platform: "linux", log });
  const fourthResult = await openExternalPath(tildePath, shell, {
    platform: "linux",
    homedir: () => repoDir,
    log,
  });

  assert.equal(firstResult.path, intended);
  assert.equal(secondResult.path, intended);
  assert.equal(thirdResult.path, intendedSpaced);
  assert.equal(fourthResult.path, intended);
  assert.deepEqual(opened, [intended, intended, intendedSpaced, intended]);
  assert.ok(!opened.includes(decoy), "decoy file must never be opened");
});

test("openExternalPath refuses symlink loop, EACCES, dangling symlink, non-directory, and missing prefix before '..' without opening lexical decoys", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lens-openpath-r4-neg-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repoDir = path.join(root, "repo");
  const outsideDir = path.join(root, "outside");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const decoy = path.join(repoDir, "report.md");
  const regularFile = path.join(repoDir, "not-a-dir.txt");
  fs.writeFileSync(decoy, "DECOY", "utf8");
  fs.writeFileSync(regularFile, "FILE", "utf8");
  fs.writeFileSync(path.join(outsideDir, "report.md"), "OUTSIDE", "utf8");

  // 1. Self-referential symlink loop -> ELOOP.
  fs.symlinkSync(path.join(repoDir, "loop"), path.join(repoDir, "loop"));
  // 2. Dangling symlink -> ENOENT when traversing.
  fs.symlinkSync(path.join(outsideDir, "missing-subdir"), path.join(repoDir, "dangling"));

  const opened = [];
  const logs = [];
  const shell = { openPath: async (target) => { opened.push(target); return ""; } };
  const log = (line, isError) => logs.push({ line, isError });

  // Symlink loop + '..' (raw absolute, file:// URL, and ~/): must refuse with ELOOP and zero shell.openPath calls.
  for (const input of [
    `${repoDir}/loop/../report.md`,
    `file://${repoDir}/loop/../report.md`,
    "~/loop/../report.md",
  ]) {
    await assert.rejects(
      openExternalPath(input, shell, { platform: "linux", homedir: () => repoDir, log }),
      (err) => err && err.code === "ELOOP",
    );
  }

  // Deterministic injected EACCES at a prefix followed by '..' (raw absolute and file:// URL): must refuse with zero shell.openPath calls.
  const restrictedPrefix = path.join(repoDir, "restricted");
  const eaccesRealpath = (candidate) => {
    if (candidate === restrictedPrefix) {
      const err = new Error(`EACCES: permission denied, lstat '${candidate}'`);
      err.code = "EACCES";
      throw err;
    }
    return fs.realpathSync.native(candidate);
  };
  for (const input of [
    `${repoDir}/restricted/../report.md`,
    `file://${repoDir}/restricted/../report.md`,
  ]) {
    await assert.rejects(
      openExternalPath(input, shell, { platform: "linux", realpathSync: eaccesRealpath, log }),
      (err) => err && err.code === "EACCES",
    );
  }

  // Dangling symlink + '..' (raw absolute, file:// URL, and ~/): must refuse and never open lexical decoy.
  for (const input of [
    `${repoDir}/dangling/../report.md`,
    `file://${repoDir}/dangling/../report.md`,
    "~/dangling/../report.md",
  ]) {
    await assert.rejects(
      openExternalPath(input, shell, { platform: "linux", homedir: () => repoDir, log }),
      /unresolved path prefix/i,
    );
  }

  // Regular file + '..' (ENOTDIR) and missing directory + '..': must refuse and never open lexical decoy.
  await assert.rejects(
    openExternalPath(`${repoDir}/not-a-dir.txt/../report.md`, shell, { platform: "linux", log }),
    (err) => err && err.code === "ENOTDIR",
  );
  await assert.rejects(
    openExternalPath(`${repoDir}/nonexistent/../report.md`, shell, { platform: "linux", log }),
    /unresolved path prefix/i,
  );

  assert.deepEqual(opened, [], "shell.openPath must never be called on refused paths");
  assert.equal(fs.readFileSync(decoy, "utf8"), "DECOY");
  assert.equal(logs.length, 10);
  assert.ok(logs.every((entry) => entry.isError === true && /\[lens:open-path\] refused \(linux\)/.test(entry.line)));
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
    homedir: () => "/home/user",
    realpathSync: (p) => p,
    log,
  });
  await openExternalPath("file:///tmp/from-url.md", shell, {
    platform: "linux",
    realpathSync: (p) => p,
    log,
  });
  assert.deepEqual(opened, [
    "/home/user/notes/readme.md",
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
