import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const port = Number(
  process.env.LENS_CAPTURE_PORT ??
    String(18_500 + Math.floor(Math.random() * 1_000)),
);
const outPath = path.resolve(
  rootDir,
  process.env.LENS_CAPTURE_OUT ?? "tmp/chat-sim-capture.png",
);
const url = `http://127.0.0.1:${port}/`;

await fs.mkdir(path.dirname(outPath), { recursive: true });
const vite = spawn(
  process.platform === "win32" ? "npm.cmd" : "npm",
  ["run", "dev", "--", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
  {
    cwd: rootDir,
    env: {
      ...process.env,
      VITE_LENS_DEV_LABEL: "Chat Sim Capture",
    },
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  },
);

vite.stdout.on("data", (chunk) => process.stdout.write(`[vite] ${chunk}`));
vite.stderr.on("data", (chunk) => process.stderr.write(`[vite] ${chunk}`));

let failed = false;
try {
  await waitForVite(vite, port, 15_000);
  await runElectronCapture({ url, outPath });
  console.log(`[capture] wrote ${outPath}`);
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : error);
} finally {
  await stopProcess(vite);
}
process.exit(failed ? 1 : 0);

function waitForVite(child, targetPort, timeoutMs) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      reject(new Error(`Vite exited before capture server was ready (${code})`));
    });
    const tryConnect = () => {
      if (settled) return;
      const socket = net.createConnection(targetPort, "127.0.0.1");
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        socket.end();
        resolve();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() - startedAt > timeoutMs) {
          settled = true;
          reject(new Error(`Timed out waiting for ${targetPort}`));
        } else {
          setTimeout(tryConnect, 100);
        }
      });
    };
    tryConnect();
  });
}

function runElectronCapture(args) {
  const child = spawn(
    electron,
    [path.join(__dirname, "electron-chat-sim-capture.cjs")],
    {
      cwd: rootDir,
      env: {
        ...process.env,
        LENS_CAPTURE_URL: args.url,
        LENS_CAPTURE_OUT: args.outPath,
      },
      stdio: "inherit",
    },
  );
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Electron capture exited with ${code}`));
    });
  });
}

function stopProcess(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const timeout = setTimeout(() => {
      killProcessTree(child, "SIGKILL");
      resolve();
    }, 1_500);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
    killProcessTree(child, "SIGTERM");
  });
}

function killProcessTree(child, signal) {
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
  }
}
