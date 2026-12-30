import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { electronSpawnSpec, ensureElectronRuntime, localPythonFor, viteSpawnSpec } from "./electron-dev.mjs";

test("localPythonFor resolves .venv\\Scripts\\python.exe on win32", () => {
  const root = "C:\\work\\egregore-lens";
  const expected = path.win32.join(root, ".venv", "Scripts", "python.exe");
  const found = localPythonFor(root, "win32", (p) => p === expected);
  assert.equal(found, expected);
});

test("localPythonFor falls back to .venv/bin/python on win32 if present", () => {
  const root = "C:\\work\\egregore-lens";
  const fallback = path.win32.join(root, ".venv", "bin", "python");
  const found = localPythonFor(root, "win32", (p) => p === fallback);
  assert.equal(found, fallback);
});

test("localPythonFor resolves .venv/bin/python on linux", () => {
  const root = "/work/egregore-lens";
  const expected = path.posix.join(root, ".venv", "bin", "python");
  const found = localPythonFor(root, "linux", (p) => p === expected);
  assert.equal(found, expected);
});

test("localPythonFor returns null when no virtualenv interpreter exists", () => {
  assert.equal(localPythonFor("/work/egregore-lens", "linux", () => false), null);
  assert.equal(localPythonFor("C:\\work\\egregore-lens", "win32", () => false), null);
});

test("viteSpawnSpec runs vite.js via node and electronSpawnSpec runs resolved electron.exe directly on win32", () => {
  const root = "C:\\work\\egregore-lens";
  const nodeExe = "C:\\Program Files\\nodejs\\node.exe";
  assert.deepEqual(viteSpawnSpec(root, "win32", nodeExe), {
    command: nodeExe,
    prefixArgs: [path.win32.join(root, "node_modules", "vite", "bin", "vite.js")],
  });
  assert.deepEqual(
    electronSpawnSpec(root, "win32", () => "electron.exe\r\n"),
    {
      command: path.win32.join(root, "node_modules", "electron", "dist", "electron.exe"),
      prefixArgs: [],
    },
  );
  assert.throws(
    () => electronSpawnSpec(root, "win32", () => "..\\evil.exe"),
    /Invalid Electron executable path/,
  );
  assert.deepEqual(viteSpawnSpec("/work/egregore-lens", "linux", "/usr/bin/node"), {
    command: "/work/egregore-lens/node_modules/.bin/vite",
    prefixArgs: [],
  });
  assert.deepEqual(electronSpawnSpec("/work/egregore-lens", "linux"), {
    command: "/work/egregore-lens/node_modules/.bin/electron",
    prefixArgs: [],
  });
});

test("ensureElectronRuntime runs install.js only when dist or path.txt is missing", () => {
  const root = "/work/lens";
  const pkgDir = path.join(root, "node_modules", "electron");
  const distDir = path.join(pkgDir, "dist");
  const pathTxt = path.join(pkgDir, "path.txt");
  const installScript = path.join(pkgDir, "install.js");
  const calls = [];
  const runSync = (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    return { status: 0 };
  };

  ensureElectronRuntime(root, () => true, runSync, "/bin/node");
  assert.equal(calls.length, 0);

  ensureElectronRuntime(root, (p) => p === distDir || p === installScript, runSync, "/bin/node");
  assert.deepEqual(calls, [{ cmd: "/bin/node", args: [installScript], cwd: root }]);

  calls.length = 0;
  ensureElectronRuntime(root, (p) => p === pathTxt || p === installScript, runSync, "/bin/node");
  assert.deepEqual(calls, [{ cmd: "/bin/node", args: [installScript], cwd: root }]);
});
