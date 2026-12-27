import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { requireHistorySoak, requireSoakedPayload } from "./history-soak.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const soak = requireHistorySoak(root);
const packageJson = JSON.parse(
  await fs.readFile(path.join(root, "package.json"), "utf8"),
);

if (process.platform !== "win32") {
  throw new Error(`Windows portable zip packaging requires win32; got ${process.platform}.`);
}

const outRoot = path.join(root, "dist-electron");
const prealphaDir = path.join(
  outRoot,
  `egregore-lens-electron-prealpha-win32-${process.arch}`,
);
const zipName = `${soak.trial ? "TRIAL-NOT-FOR-DISTRIBUTION-" : ""}Egregore_Lens-${packageJson.version}-prealpha-win32-${process.arch}.zip`;
const outputPath = path.join(outRoot, zipName);
const shaPath = `${outputPath}.sha256`;

const skipPrealpha =
  process.argv.includes("--skip-prealpha") ||
  process.env.LENS_ELECTRON_WIN32_SKIP_PREALPHA === "1";

if (skipPrealpha) {
  console.error(
    "Refused: --skip-prealpha / LENS_ELECTRON_WIN32_SKIP_PREALPHA would package an existing prealpha bundle that no current build verified. Run without it so the build runs first.",
  );
  process.exit(2);
}

await run("npm.cmd", ["run", "electron:prealpha"], true);

await assertFile(path.join(prealphaDir, "egregore-lens.exe"), "Electron Windows binary");
await assertFile(
  path.join(prealphaDir, "resources", "python", "python.exe"),
  "bundled Windows Python interpreter",
);
if (await pathExists(path.join(prealphaDir, "resources", "nexus"))) {
  await assertFile(
    path.join(prealphaDir, "resources", "nexus", "bin", "nexus.exe"),
    "bundled Windows Nexus binary",
  );
}

requireSoakedPayload(prealphaDir, soak);
await fs.rm(outputPath, { force: true });
await fs.rm(shaPath, { force: true });

await run(
  "powershell.exe",
  [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    `Compress-Archive -Path '${prealphaDir.replace(/'/g, "''")}' -DestinationPath '${outputPath.replace(/'/g, "''")}' -CompressionLevel Optimal -Force`,
  ],
  false,
);

const digest = crypto.createHash("sha256").update(await fs.readFile(outputPath)).digest("hex");
await fs.writeFile(shaPath, `${digest}  ${zipName}\n`, "utf8");
console.log(`Electron Windows portable zip: ${path.relative(root, outputPath)} (${digest})`);

async function run(command, args, shell) {
  const child = spawn(command, args, {
    cwd: root,
    stdio: "inherit",
    shell,
  });
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  if (code !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${code}`);
  }
}

async function pathExists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function assertFile(filePath, label) {
  try {
    const stat = await fs.stat(filePath);
    if (stat.isFile()) return;
  } catch {
    // handled below
  }
  throw new Error(`${label} not found at ${path.relative(root, filePath)}`);
}
