"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { ensurePrivateSubdir } = require("./mobileDesktop.cjs");

function tempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-mobile-desktop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("ensurePrivateSubdir skips POSIX uid and mode checks on win32", async (t) => {
  const root = tempRoot(t);
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const origGetuid = Object.getOwnPropertyDescriptor(process, "getuid");
  const origLstat = fsp.lstat;

  Object.defineProperty(process, "platform", {
    value: "win32",
    configurable: true,
  });
  Object.defineProperty(process, "getuid", {
    value: undefined,
    configurable: true,
  });
  fsp.lstat = async (...args) => {
    const stat = await origLstat.call(fsp, ...args);
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
      uid: 0,
      mode: 0o40777,
    });
  };

  try {
    const created = await ensurePrivateSubdir(root, ["attachments", "files"]);
    assert.equal(created, path.join(fs.realpathSync(root), "attachments", "files"));
    const existing = await ensurePrivateSubdir(root, ["attachments", "files"]);
    assert.equal(existing, created);
  } finally {
    fsp.lstat = origLstat;
    if (origPlatform) Object.defineProperty(process, "platform", origPlatform);
    if (origGetuid) Object.defineProperty(process, "getuid", origGetuid);
  }
});

test("ensurePrivateSubdir still rejects symlinks on win32", async (t) => {
  const root = tempRoot(t);
  const realTarget = path.join(root, "real");
  fs.mkdirSync(realTarget);
  fs.symlinkSync(realTarget, path.join(root, "attachments"));

  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const origGetuid = Object.getOwnPropertyDescriptor(process, "getuid");
  Object.defineProperty(process, "platform", {
    value: "win32",
    configurable: true,
  });
  Object.defineProperty(process, "getuid", {
    value: undefined,
    configurable: true,
  });

  try {
    await assert.rejects(
      ensurePrivateSubdir(root, ["attachments", "files"]),
      /not private/,
    );
  } finally {
    if (origPlatform) Object.defineProperty(process, "platform", origPlatform);
    if (origGetuid) Object.defineProperty(process, "getuid", origGetuid);
  }
});

test("ensurePrivateSubdir enforces private mode on posix", { skip: process.platform === "win32" }, async (t) => {
  const root = tempRoot(t);
  const openDir = path.join(root, "attachments");
  fs.mkdirSync(openDir, { mode: 0o755 });
  fs.chmodSync(openDir, 0o755);

  await assert.rejects(
    ensurePrivateSubdir(root, ["attachments", "files"]),
    /not private/,
  );
});
