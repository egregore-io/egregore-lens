import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const requestedPort = Number(process.env.LENS_DEV_PORT || 1421);
const lensPython = resolveLensPython();
const electronBin =
  process.platform === "win32"
    ? path.join(root, "node_modules", ".bin", "electron.cmd")
    : path.join(root, "node_modules", ".bin", "electron");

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
    // Fall through to electron/main.cjs's own python resolution.
  }
  return undefined;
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
  if (process.env.LENS_DEV_PORT) return startPort;
  for (let candidate = startPort; candidate < startPort + 30; candidate += 1) {
    if (!(await isPortOpen(candidate))) return candidate;
  }
  throw new Error(
    `Could not find a free Vite port from ${startPort} to ${startPort + 29}`,
  );
}

async function waitForVite(port) {
  const url = devUrlFor(port);
  for (let i = 0; i < 80; i += 1) {
    if (await isPortOpen(port)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for Vite on ${url}`);
}

const port = await findDevPort(requestedPort);
const url = devUrlFor(port);
const hasExistingVite = await isPortOpen(port);
const vite = hasExistingVite
  ? null
  : spawn("npm", ["run", "dev"], {
      cwd: root,
      // Vite's interactive stdin handler can throw an uncaught EIO when the
      // terminal is interrupted/closed under newer Node builds. Lens does not use
      // Vite's stdin commands, so keep stdout/stderr visible but do not hand it the
      // controlling TTY.
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        ...process.env,
        LENS_VITE_USE_POLLING: process.env.LENS_VITE_USE_POLLING ?? "1",
        LENS_DEV_PORT: String(port),
      },
    });
vite?.on("exit", (code) => {
  if (code !== 0) process.exit(code ?? 1);
});

if (!hasExistingVite) await waitForVite(port);

const electron = spawn(electronBin, ["electron/main.cjs"], {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env,
    NODE_ENV: "development",
    VITE_DEV_SERVER_URL: url,
    ...(lensPython ? { LENS_PYTHON: lensPython } : {}),
  },
});

const shutdown = () => {
  electron.kill();
  vite?.kill();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

const [code] = await once(electron, "exit");
vite?.kill();
process.exit(code ?? 0);
