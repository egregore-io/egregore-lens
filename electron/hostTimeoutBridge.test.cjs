"use strict";

// Real Electron 37 control with contextIsolation: true and electron/preload.cjs:
// proves a host PendingInvokeRegistry deadline (shorter than the 3s renderer timer)
// reaches the isolated renderer world via `window.lensElectron.invokeEnvelope`
// with its transport-owned `code: "BACKEND_TIMEOUT"` discriminator intact, while
// normal replies and ordinary errors (even with timeout wording) stay distinct.

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const rootDir = path.resolve(__dirname, "..");
const electronBin = path.join(rootDir, "node_modules/.bin/electron");

function runInRealElectron(scriptPath, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      electronBin,
      [
        "--no-sandbox",
        "--disable-gpu-sandbox",
        "--use-gl=angle",
        "--use-angle=swiftshader",
        scriptPath,
      ],
      {
        cwd: rootDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

test("real Electron contextBridge preserves host BACKEND_TIMEOUT discriminator before 3s renderer timer", async (t) => {
  if (!fs.existsSync(electronBin)) {
    t.skip("Electron binary not installed");
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-host-timeout-"));
  const harnessPath = path.join(tmpDir, "harness.cjs");
  const preloadPath = path.join(rootDir, "electron", "preload.cjs");
  const pendingPath = path.join(rootDir, "electron", "pendingInvokes.cjs");

  fs.writeFileSync(
    harnessPath,
    `"use strict";
const { app, BrowserWindow, ipcMain } = require("electron");
const { PendingInvokeRegistry } = require(${JSON.stringify(pendingPath)});

app.setPath("userData", ${JSON.stringify(path.join(tmpDir, "user-data"))});

app.whenReady().then(async () => {
  // Short host deadline (250ms) — strictly shorter than the 3000ms renderer timer.
  const pending = new PendingInvokeRegistry({ timeoutMs: 250, maxPending: 8 });
  let nextId = 1;

  ipcMain.handle("lens:invoke", async (_event, command, args) => {
    try {
      const value = await new Promise((resolve, reject) => {
        const id = nextId++;
        if (!pending.register(id, command, resolve, reject)) return;
        if (command === "projects.ok") {
          pending.resolve(id, { projects: [{ id: "p1", name: "Alpha" }] });
        } else if (command === "projects.ordinary_error") {
          pending.reject(id, new Error("downstream provider timed out after 500ms"));
        }
        // "projects.list_projects" intentionally never resolves -> host 250ms timeout fires.
      });
      return { __lensInvokeResult: true, value };
    } catch (error) {
      if (error && error.code === "BACKEND_TIMEOUT") {
        return {
          __lensInvokeResult: false,
          code: "BACKEND_TIMEOUT",
          label: error.label || command || "Python bridge invoke",
          timeoutMs: typeof error.timeoutMs === "number" ? error.timeoutMs : pending.timeoutMs,
          message: error.message || "timed out",
        };
      }
      throw error;
    }
  });

  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: ${JSON.stringify(preloadPath)},
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  await win.loadURL("data:text/html,<!doctype html><html><body>ok</body></html>");

  const report = await win.webContents.executeJavaScript(\`(async () => {
    const ok = await window.lensElectron.invokeEnvelope("projects.ok", {});
    const hostTimeout = await window.lensElectron.invokeEnvelope("projects.list_projects", {});
    let ordinaryError = null;
    try {
      await window.lensElectron.invokeEnvelope("projects.ordinary_error", {});
    } catch (err) {
      ordinaryError = {
        message: err && err.message ? err.message : String(err),
        code: err && typeof err === "object" ? err.code ?? null : null,
      };
    }
    return { ok, hostTimeout, ordinaryError };
  })()\`);

  process.stdout.write("HOST_TIMEOUT_REPORT:" + JSON.stringify(report) + "\\n");
  win.destroy();
  app.quit();
}).catch((err) => {
  process.stderr.write(String(err) + "\\n");
  app.exit(1);
});
`,
    "utf8",
  );

  let xvfb = null;
  const env = { ...process.env };
  if (!env.DISPLAY) {
    const display = ":98";
    xvfb = spawn("Xvfb", [display, "-screen", "0", "800x600x24", "-nolisten", "tcp"], {
      stdio: "ignore",
      detached: true,
    });
    env.DISPLAY = display;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }

  try {
    const result = await runInRealElectron(harnessPath, env);
    assert.equal(result.code, 0, `Electron exited ${result.code}: ${result.stderr}`);
    const marker = result.stdout
      .split("\n")
      .find((line) => line.startsWith("HOST_TIMEOUT_REPORT:"));
    assert.ok(marker, `Missing report marker in stdout: ${result.stdout}\nstderr: ${result.stderr}`);
    const report = JSON.parse(marker.slice("HOST_TIMEOUT_REPORT:".length));

    assert.deepEqual(report.ok, {
      __lensInvokeResult: true,
      value: { projects: [{ id: "p1", name: "Alpha" }] },
    });
    assert.equal(report.hostTimeout.__lensInvokeResult, false);
    assert.equal(report.hostTimeout.code, "BACKEND_TIMEOUT");
    assert.equal(report.hostTimeout.label, "projects.list_projects");
    assert.equal(report.hostTimeout.timeoutMs, 250);
    assert.match(report.hostTimeout.message, /projects\.list_projects timed out after 250ms/);

    assert.ok(report.ordinaryError);
    assert.equal(report.ordinaryError.code, null);
    assert.match(report.ordinaryError.message, /downstream provider timed out after 500ms/);
  } finally {
    if (xvfb && xvfb.exitCode === null) {
      try {
        process.kill(-xvfb.pid, "SIGTERM");
      } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
