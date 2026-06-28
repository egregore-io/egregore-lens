import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const requestedPort = Number(process.env.LENS_DEV_PORT || 1421);
const lensPython = resolveLensPython();
// Optional Chromium switches, opt-in via env so a normal launch is untouched:
//   LENS_REMOTE_DEBUG_PORT=9222  attach Playwright/CDP to the live renderer
//   LENS_GL=swiftshader          software GL where hardware GL crashes (headless)
// This is what makes `npm run electron:dev` the SAME command used for CDP driving,
// instead of a hand-rolled raw `electron ...` invocation that drifts from this one.
const remoteDebugPort =
  process.env.LENS_REMOTE_DEBUG_PORT || process.env.LENS_CDP_PORT || "";
const glBackend = process.env.LENS_GL || "";

const electronBin =
  process.platform === "win32"
    ? path.join(root, "node_modules", ".bin", "electron.cmd")
    : path.join(root, "node_modules", ".bin", "electron");
const viteBin =
  process.platform === "win32"
    ? path.join(root, "node_modules", ".bin", "vite.cmd")
    : path.join(root, "node_modules", ".bin", "vite");

function log(...args) {
  console.log("[electron-dev]", ...args);
}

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

// True ONLY when a real Vite dev server is actually serving on the port. Two
// deliberate choices kill two old finicky failures:
//   - probe over HTTP via `localhost` (Vite binds IPv6-only [::1] here, and a raw
//     127.0.0.1 TCP connect would miss it; a half-booted Vite also accepts the
//     socket before it serves, so a connect check would false-positive).
//   - require Vite's injected `/@vite/client` marker, so a non-Vite squatter that
//     happens to answer 200 is NOT mistaken for our dev server (which used to make
//     Electron load a stranger's page → white screen).
async function viteServing(port) {
  try {
    const res = await fetch(devUrlFor(port), {
      method: "GET",
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return false;
    const body = await res.text();
    return body.includes("/@vite/client");
  } catch {
    return false;
  }
}

// Guarantee exactly one healthy Vite on `port` — never the old "scan for the next
// free port" that spawned 1421 -> 1422 -> 1423 ... and orphaned each. Reuse a server
// already serving; otherwise spawn ours and wait until it serves OR dies. If it dies
// during boot (almost always: the port is held by something else, since Vite uses
// strictPort), fail LOUD with a fixable message instead of a cryptic strictPort stack
// or a silent half-start, and never blind-spawn onto a bound port (the suicide race).
async function ensureVite(port) {
  if (await viteServing(port)) {
    log(`reusing the Vite already serving ${devUrlFor(port)}`);
    return null;
  }

  log(`starting Vite on ${devUrlFor(port)}`);
  const vite = spawn(viteBin, [], {
    cwd: root,
    // Spawn the Vite binary DIRECTLY, not via `npm run dev`. Through npm the child
    // handle is the npm process, so vite.kill() on shutdown only signals npm and the
    // real server orphans to init, holding the port forever. As a direct child,
    // kill() actually stops Vite, so Electron's exit takes Vite down with it.
    stdio: ["ignore", "inherit", "inherit"],
    env: {
      ...process.env,
      LENS_VITE_USE_POLLING: process.env.LENS_VITE_USE_POLLING ?? "1",
      LENS_DEV_PORT: String(port),
    },
  });

  let exit = null;
  vite.on("exit", (code, signal) => {
    exit = { code, signal };
  });

  // Up to 60s (240 * 250ms): generous for a cold first boot (deps optimize, native
  // esbuild) without hanging forever.
  for (let i = 0; i < 240; i += 1) {
    if (exit) {
      // Our Vite died before it served. If a healthy Vite is nonetheless on the port,
      // another launcher won the race — reuse it. Otherwise it's a real conflict.
      if (await viteServing(port)) {
        log(`our Vite exited but a healthy server holds ${devUrlFor(port)} — reusing it`);
        return null;
      }
      throw new Error(
        `Vite exited during startup (code ${exit.code}, signal ${exit.signal}). ` +
          `Port ${port} is likely held by another process (Vite uses strictPort). ` +
          `Free it, or relaunch with a different LENS_DEV_PORT.`,
      );
    }
    if (await viteServing(port)) {
      log(`Vite ready on ${devUrlFor(port)}`);
      return vite;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for Vite to serve ${devUrlFor(port)} (60s).`);
}

const port = requestedPort;
const url = devUrlFor(port);

log(`python: ${lensPython ?? "(electron/main.cjs default)"}`);
const vite = await ensureVite(port);

// Once Electron is up, a Vite hiccup must NOT tear the whole app down — that aggressive
// exit-then-process.exit() was a big source of "it just died on me". Log it loudly and
// leave Electron running off the last-served bundle; the user decides whether to restart.
let shuttingDown = false;
vite?.on("exit", (code, signal) => {
  if (shuttingDown) return;
  log(
    `WARNING: Vite exited (code ${code}, signal ${signal}). HMR is dead and reloads ` +
      `may white-screen — restart \`npm run electron:dev\` when you're ready.`,
  );
});

const electronArgs = [];
if (glBackend) electronArgs.push(`--use-gl=${glBackend}`);
if (remoteDebugPort) electronArgs.push(`--remote-debugging-port=${remoteDebugPort}`);
electronArgs.push("electron/main.cjs");

if (glBackend) log(`GL backend: ${glBackend}`);
if (remoteDebugPort) {
  log(`remote debugging on http://localhost:${remoteDebugPort} — attach Playwright/CDP here`);
}

const electron = spawn(electronBin, electronArgs, {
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
  shuttingDown = true;
  electron.kill();
  vite?.kill();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

const [code] = await once(electron, "exit");
shuttingDown = true;
vite?.kill();
process.exit(code ?? 0);
