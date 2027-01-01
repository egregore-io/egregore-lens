import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = fs.realpathSync(process.cwd());
const requestedPort = Number(process.env.LENS_DEV_PORT || 1421);
const explicitPort = Boolean(process.env.LENS_DEV_PORT);
let lensPython;
// Optional Chromium switches, opt-in via env so a normal launch is untouched:
//   LENS_REMOTE_DEBUG_PORT=9222  attach Playwright/CDP to the live renderer
//   LENS_GL=swiftshader          software GL where hardware GL crashes (headless)
// This is what makes `npm run electron:dev` the SAME command used for CDP driving,
// instead of a hand-rolled raw `electron ...` invocation that drifts from this one.
const remoteDebugPort =
  process.env.LENS_REMOTE_DEBUG_PORT || process.env.LENS_CDP_PORT || "";
const glBackend = process.env.LENS_GL || "";

export function viteSpawnSpec(
  worktreePath,
  platform = process.platform,
  execPath = process.execPath,
) {
  if (platform === "win32") {
    return {
      command: execPath,
      prefixArgs: [path.win32.join(worktreePath, "node_modules", "vite", "bin", "vite.js")],
    };
  }
  return {
    command: path.posix.join(worktreePath, "node_modules", ".bin", "vite"),
    prefixArgs: [],
  };
}

export function electronSpawnSpec(
  worktreePath,
  platform = process.platform,
  readFileSync = fs.readFileSync,
) {
  if (platform === "win32") {
    const pkgDir = path.win32.join(worktreePath, "node_modules", "electron");
    const pathTxt = path.win32.join(pkgDir, "path.txt");
    const rel = String(readFileSync(pathTxt, "utf8")).trim();
    if (!rel || path.win32.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
      throw new Error(`Invalid Electron executable path in ${pathTxt}`);
    }
    const distDir = path.win32.join(pkgDir, "dist");
    return {
      command: path.win32.join(distDir, rel),
      prefixArgs: [],
    };
  }
  return {
    command: path.posix.join(worktreePath, "node_modules", ".bin", "electron"),
    prefixArgs: [],
  };
}

export function ensureElectronRuntime(
  worktreePath,
  existsSync = fs.existsSync,
  runSync = spawnSync,
  execPath = process.execPath,
) {
  const pkgDir = path.join(worktreePath, "node_modules", "electron");
  const distDir = path.join(pkgDir, "dist");
  const pathTxt = path.join(pkgDir, "path.txt");
  if (existsSync(distDir) && existsSync(pathTxt)) return;
  const installScript = path.join(pkgDir, "install.js");
  if (!existsSync(installScript)) return;
  const res = runSync(execPath, [installScript], {
    cwd: worktreePath,
    stdio: "inherit",
  });
  if (res.status !== 0) {
    throw new Error(
      `Electron runtime install failed (${installScript} exited ${res.status ?? res.error?.message ?? "unknown"})`,
    );
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) ensureElectronRuntime(root);
const electronSpec = isDirectRun ? electronSpawnSpec(root) : null;
const viteSpec = viteSpawnSpec(root);

function log(...args) {
  console.log("[electron-dev]", ...args);
}

export function localPythonFor(
  worktreePath,
  platform = process.platform,
  existsSync = fs.existsSync,
) {
  const candidates =
    platform === "win32"
      ? [
          path.win32.join(worktreePath, ".venv", "Scripts", "python.exe"),
          path.win32.join(worktreePath, ".venv", "bin", "python"),
        ]
      : [path.posix.join(worktreePath, ".venv", "bin", "python")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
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
  return `http://127.0.0.1:${port}`;
}

function portIsAvailable(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.unref();
    probe.once("error", () => resolve(false));
    probe.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      probe.close(() => resolve(true));
    });
  });
}

// A Vite is reusable only when its config-published real root matches THIS
// worktree. Port-only reuse made main Electron load a different worktree on
// 127.0.0.1 while another Vite owned [::1], producing stale HMR and duplicate
// React modules. Pinning IPv4 plus an identity endpoint closes both splits.
async function viteStatus(port) {
  try {
    const res = await fetch(devUrlFor(port), {
      method: "GET",
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return "foreign";
    const body = await res.text();
    if (!body.includes("/@vite/client")) return "foreign";
    try {
      const identity = await fetch(`${devUrlFor(port)}/__lens_dev_identity`, {
        cache: "no-store",
        signal: AbortSignal.timeout(1500),
      });
      if (!identity.ok) return "foreign";
      const payload = await identity.json();
      return payload?.root === root ? "ours" : "foreign";
    } catch {
      // A server already answered on this port, but it did not publish our
      // identity contract (old/foreign Vite, invalid JSON, or a stalled route).
      return "foreign";
    }
  } catch {
    // Fetch failure alone does not prove a port is free: a bound service can
    // time out or reset HTTP. Never launch over an occupied foreign socket.
    return (await portIsAvailable(port)) ? "absent" : "foreign";
  }
}

// Reuse only this worktree. An explicit port collision fails loud; the default
// port may fall forward to the first empty port because the direct child is
// reaped with Electron and cannot create the old orphaned-server chain.
async function ensureVite(requested) {
  let port = requested;
  let status = await viteStatus(port);
  if (status === "ours") {
    log(`reusing this worktree's Vite at ${devUrlFor(port)}`);
    return { port, vite: null };
  }
  if (status === "foreign") {
    if (explicitPort) {
      throw new Error(
        `${devUrlFor(port)} is a Vite from another worktree. Stop it or choose ` +
          `a different LENS_DEV_PORT; Electron will not load foreign source.`,
      );
    }
    let fallbackPort = null;
    for (let candidate = requested + 1; candidate < requested + 100; candidate += 1) {
      status = await viteStatus(candidate);
      if (status === "ours") {
        log(`reusing this worktree's Vite at ${devUrlFor(candidate)}`);
        return { port: candidate, vite: null };
      }
      if (status === "absent") {
        fallbackPort = candidate;
        break;
      }
    }
    if (fallbackPort === null) {
      throw new Error(
        `No free Lens dev port found from ${requested + 1} through ${requested + 99}.`,
      );
    }
    port = fallbackPort;
    log(
      `${devUrlFor(requested)} belongs to another worktree; using ${devUrlFor(port)}`,
    );
  }

  log(`starting Vite on ${devUrlFor(port)}`);
  const vite = spawn(
    viteSpec.command,
    [...viteSpec.prefixArgs, "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
    {
      cwd: root,
      // Spawn Vite DIRECTLY, not through npm, so shutdown reaps the actual
      // server process instead of leaving a port-owning grandchild behind.
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        ...process.env,
        LENS_VITE_USE_POLLING: process.env.LENS_VITE_USE_POLLING ?? "1",
        LENS_DEV_PORT: String(port),
      },
    },
  );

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
      if ((await viteStatus(port)) === "ours") {
        log(`our Vite exited but a healthy server holds ${devUrlFor(port)} — reusing it`);
        return { port, vite: null };
      }
      throw new Error(
        `Vite exited during startup (code ${exit.code}, signal ${exit.signal}). ` +
          `Port ${port} is likely held by another process (Vite uses strictPort). ` +
          `Free it, or relaunch with a different LENS_DEV_PORT.`,
      );
    }
    if ((await viteStatus(port)) === "ours") {
      log(`Vite ready on ${devUrlFor(port)}`);
      return { port, vite };
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for Vite to serve ${devUrlFor(port)} (60s).`);
}

if (isDirectRun) {
  lensPython = resolveLensPython();
  await (await import("./bundle-discussions-host.mjs")).bundleDiscussionsHost();

  log(`python: ${lensPython ?? "(electron/main.cjs default)"}`);
  const ensured = await ensureVite(requestedPort);
  const { port, vite } = ensured;
  const url = devUrlFor(port);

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
  if (glBackend === "swiftshader") {
    // Chromium/Electron 37 no longer accepts `--use-gl=swiftshader`; it enters
    // a GPU respawn loop and then SIGTRAPs. SwiftShader is an ANGLE backend.
    electronArgs.push("--use-gl=angle", "--use-angle=swiftshader");
  } else if (glBackend) {
    electronArgs.push(`--use-gl=${glBackend}`);
  }
  if (remoteDebugPort) electronArgs.push(`--remote-debugging-port=${remoteDebugPort}`);
  electronArgs.push("electron/main.cjs");

  if (glBackend) log(`GL backend: ${glBackend}`);
  if (remoteDebugPort) {
    log(`remote debugging on http://localhost:${remoteDebugPort} — attach Playwright/CDP here`);
  }

  const electron = spawn(electronSpec.command, [...electronSpec.prefixArgs, ...electronArgs], {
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
}
