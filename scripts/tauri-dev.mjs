import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import {
  lensPythonPathEnv,
  resolvePactreeRustPath,
} from "./tauri-dev-support.mjs";

const root = process.cwd();
const requestedPort = Number(process.env.LENS_DEV_PORT || 1421);
const tauriBin =
  process.platform === "win32"
    ? path.join(root, "node_modules", ".bin", "tauri.cmd")
    : path.join(root, "node_modules", ".bin", "tauri");
const cargoRunner = path.join(root, "scripts", "cargo-with-pactree-config.mjs");
const pythonLibPath =
  process.env.LENS_PYTHON_LIB ||
  path.join(
    process.env.HOME || "",
    ".local/share/uv/python/cpython-3.11.14-linux-x86_64-gnu/lib",
  );

function localPythonFor(worktreePath) {
  const python = path.join(worktreePath, ".venv", "bin", "python");
  return fs.existsSync(python) ? python : null;
}

function resolveLensPython() {
  if (process.env.LENS_PYTHON) return process.env.LENS_PYTHON;
  const localPython = localPythonFor(root);
  if (localPython) return localPython;
  try {
    const result = spawnSync("git", ["worktree", "list", "--porcelain"], {
      cwd: root,
      encoding: "utf8",
    });
    if (result.status === 0) {
      for (const line of result.stdout.split("\n")) {
        if (!line.startsWith("worktree ")) continue;
        const candidate = localPythonFor(line.slice("worktree ".length));
        if (candidate) return candidate;
      }
    }
  } catch {
    // Keep the old VIRTUAL_ENV fallback below.
  }
  return undefined;
}

function venvForPython(python) {
  if (!python) return process.env.VIRTUAL_ENV || path.join(process.env.HOME || "", "Projects/egregore-lens/.venv");
  return path.dirname(path.dirname(python));
}

function devUrlFor(port) {
  return `http://localhost:${port}`;
}

function isPortOpen(port) {
  return fetch(devUrlFor(port), { method: "HEAD" })
    .then((response) => response.ok || response.status < 500)
    .catch(() => false);
}

async function findDevPort(startPort) {
  if (process.env.LENS_DEV_PORT) {
    if (await isPortOpen(startPort)) {
      throw new Error(
        `LENS_DEV_PORT=${startPort} is already serving something. Stop that dev server or choose another port.`,
      );
    }
    return startPort;
  }
  for (let candidate = startPort; candidate < startPort + 30; candidate += 1) {
    if (!(await isPortOpen(candidate))) return candidate;
  }
  throw new Error(
    `Could not find a free Vite port from ${startPort} to ${startPort + 29}`,
  );
}

const port = await findDevPort(requestedPort);
const url = devUrlFor(port);
const lensPython = resolveLensPython();
const venv = venvForPython(lensPython);
const pactreePath = resolvePactreeRustPath(root);
const existingLdPath = process.env.LD_LIBRARY_PATH || "";
const ldPath =
  pythonLibPath && fs.existsSync(pythonLibPath)
    ? `${pythonLibPath}${existingLdPath ? `:${existingLdPath}` : ""}`
    : existingLdPath;

const config = JSON.stringify({
  build: {
    devUrl: url,
  },
});

const env = {
  ...process.env,
  CHOKIDAR_INTERVAL: process.env.CHOKIDAR_INTERVAL || "1000",
  CHOKIDAR_USEPOLLING: process.env.CHOKIDAR_USEPOLLING || "1",
  LENS_VITE_POLL_INTERVAL: process.env.LENS_VITE_POLL_INTERVAL || "1000",
  LENS_VITE_USE_POLLING: process.env.LENS_VITE_USE_POLLING || "1",
  LENS_DEV_PORT: String(port),
  PYTHONDONTWRITEBYTECODE: "1",
  VIRTUAL_ENV: venv,
  LENS_RESOLVED_PACTREE_RUST_PATH: pactreePath,
  ...lensPythonPathEnv(root),
  ...(ldPath ? { LD_LIBRARY_PATH: ldPath } : {}),
  ...(lensPython ? { LENS_PYTHON: lensPython } : {}),
};

console.log(`[tauri-dev] using ${url}`);
console.log(`[tauri-dev] VIRTUAL_ENV=${venv}`);
console.log(`[tauri-dev] pactree=${pactreePath}`);

const child = spawn(
  tauriBin,
  [
    "dev",
    "--runner",
    cargoRunner,
    "--config",
    config,
    ...process.argv.slice(2),
  ],
  {
    cwd: root,
    stdio: "inherit",
    env,
  },
);

child.on("exit", (code) => process.exit(code ?? 0));
