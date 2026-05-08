import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const port = Number(process.env.LENS_DEV_PORT || 1421);
const url = `http://localhost:${port}`;
const electronBin =
  process.platform === "win32"
    ? path.join(root, "node_modules", ".bin", "electron.cmd")
    : path.join(root, "node_modules", ".bin", "electron");

function isPortOpen() {
  return fetch(url, { method: "HEAD" })
    .then((response) => response.ok || response.status < 500)
    .catch(() => false);
}

async function waitForVite() {
  for (let i = 0; i < 80; i += 1) {
    if (await isPortOpen()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for Vite on ${url}`);
}

let vite;
if (!(await isPortOpen())) {
  vite = spawn("npm", ["run", "dev"], {
    cwd: root,
    stdio: "inherit",
    env: process.env,
  });
  vite.on("exit", (code) => {
    if (code !== 0) process.exit(code ?? 1);
  });
}

await waitForVite();

const electron = spawn(electronBin, ["electron/main.cjs"], {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env,
    NODE_ENV: "development",
    VITE_DEV_SERVER_URL: url,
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
