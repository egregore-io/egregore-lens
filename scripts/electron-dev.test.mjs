import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { localPythonFor } from "./electron-dev.mjs";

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
