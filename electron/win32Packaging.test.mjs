import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import supervisor from "./nexusSupervisor.cjs";
import { platformBinaryRelPath, resolveWin32NodeExe } from "../scripts/bundle-electron-nexus.mjs";
import { pythonExecutablePath } from "../scripts/bundle-electron-python.mjs";

const { isValidIpcEndpointPath } = supervisor;

test("isValidIpcEndpointPath accepts Windows named pipes and POSIX absolute sockets while rejecting relative/null paths", () => {
  assert.equal(isValidIpcEndpointPath("\\\\.\\pipe\\nexus-daemon-abc", "win32"), true);
  assert.equal(isValidIpcEndpointPath("C:\\Users\\demo\\.nexus\\daemon.sock", "win32"), true);
  assert.equal(isValidIpcEndpointPath("relative\\pipe", "win32"), false);
  assert.equal(isValidIpcEndpointPath("\\\\.\\pipe\\", "win32"), false);
  assert.equal(isValidIpcEndpointPath("/tmp/nexus/daemon-ipc.sock", "linux"), true);
  assert.equal(isValidIpcEndpointPath("relative/daemon-ipc.sock", "linux"), false);
  assert.equal(isValidIpcEndpointPath("/tmp/bad\0path", "linux"), false);
});

test("platformBinaryRelPath appends .exe on win32 only for bare binary paths", () => {
  assert.equal(platformBinaryRelPath("bin/nexus", "linux"), "bin/nexus");
  assert.equal(platformBinaryRelPath("bin/nexus", "win32"), "bin/nexus.exe");
  assert.equal(platformBinaryRelPath("bin/nexus-identities", "win32"), "bin/nexus-identities.exe");
  assert.equal(platformBinaryRelPath("bin/nexus.exe", "win32"), "bin/nexus.exe");
  assert.equal(platformBinaryRelPath("scripts/gateway-serve.mjs", "win32"), "scripts/gateway-serve.mjs");
});

test("resolveWin32NodeExe selects LENS_BUNDLE_NODE_EXE or native node.exe and rejects non-node binaries", () => {
  assert.equal(
    resolveWin32NodeExe({ env: { LENS_BUNDLE_NODE_EXE: "/opt/node/node.exe" }, execPath: "/usr/bin/node" }),
    path.resolve("/opt/node/node.exe"),
  );
  assert.equal(
    resolveWin32NodeExe({ env: {}, execPath: "C:\\Program Files\\nodejs\\node.exe" }),
    "C:\\Program Files\\nodejs\\node.exe",
  );
  assert.equal(
    resolveWin32NodeExe({ env: {}, execPath: "/usr/bin/node" }),
    null,
  );
});

test("pythonExecutablePath selects python.exe on win32 and bin/python3 on POSIX", () => {
  assert.equal(pythonExecutablePath("/bundle/python", "win32"), path.join("/bundle/python", "python.exe"));
  assert.equal(pythonExecutablePath("/bundle/python", "linux"), path.join("/bundle/python", "bin", "python3"));
});

test("electron/main.cjs treats packaged builds as production even when NODE_ENV is unset", () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, "main.cjs"), "utf8");
  assert.match(src, /app\?\.isPackaged/);
});

test("both release jobs require only the remaining Python workspace dependency", () => {
  const workflow = fs.readFileSync(path.join(import.meta.dirname, "../.github/workflows/release-electron.yml"), "utf8");
  assert.doesNotMatch(workflow, /egregore-v2/);
  assert.ok(workflow.includes("../pactree-py"));
  assert.ok(workflow.includes("..\\pactree-py"));
});
