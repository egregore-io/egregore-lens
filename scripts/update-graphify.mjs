#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const COMMANDS = new Set([
  "update",
  "watch",
  "check",
  "install-hook",
  "uninstall-hook",
  "hook-status",
]);

const rawArgs = process.argv.slice(2);

if (rawArgs.includes("--help") || rawArgs.includes("-h")) {
  printUsage();
  process.exit(0);
}

let command = "update";
if (rawArgs[0] && COMMANDS.has(rawArgs[0])) {
  command = rawArgs.shift();
}

const separatorIndex = rawArgs.indexOf("--");
const scriptArgs =
  separatorIndex >= 0 ? rawArgs.slice(0, separatorIndex) : rawArgs.slice();
const graphifyPassthrough =
  separatorIndex >= 0 ? rawArgs.slice(separatorIndex + 1) : [];

let target = ".";
if (!command.includes("hook") && scriptArgs[0] && !scriptArgs[0].startsWith("-")) {
  target = scriptArgs.shift();
}

const extraArgs = [...scriptArgs, ...graphifyPassthrough];

const graphifyArgs = argsFor(command, target, extraArgs);
ensureGraphify();

console.log(`[graphify] ${["graphify", ...graphifyArgs].join(" ")}`);
const result = spawnSync("graphify", graphifyArgs, {
  cwd: REPO_ROOT,
  env: process.env,
  stdio: "inherit",
});

if (result.error) {
  console.error(`[graphify] failed to start: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 0);

function argsFor(commandName, targetPath, passthrough) {
  switch (commandName) {
    case "update":
      return ["update", targetPath, ...passthrough];
    case "watch":
      return ["watch", targetPath, ...passthrough];
    case "check":
      return ["check-update", targetPath, ...passthrough];
    case "install-hook":
      return ["hook", "install", ...passthrough];
    case "uninstall-hook":
      return ["hook", "uninstall", ...passthrough];
    case "hook-status":
      return ["hook", "status", ...passthrough];
    default:
      throw new Error(`unknown command: ${commandName}`);
  }
}

function ensureGraphify() {
  const check = spawnSync("graphify", ["--help"], {
    cwd: REPO_ROOT,
    stdio: "ignore",
  });

  if (check.error?.code === "ENOENT") {
    console.error(
      "[graphify] graphify is not installed or is not on PATH. Install graphify before running this script.",
    );
    process.exit(127);
  }

  if (check.error) {
    console.error(`[graphify] could not check graphify: ${check.error.message}`);
    process.exit(1);
  }
}

function printUsage() {
  console.log(`Usage:
  node scripts/update-graphify.mjs [command] [target] [-- graphify args]

Commands:
  update          Re-extract code files and update graphify-out/graph.json.
  watch           Watch the target and rebuild the graph on code changes.
  check           Check graphify's needs_update flag.
  install-hook    Install graphify post-commit/post-checkout git hooks.
  uninstall-hook  Remove graphify git hooks.
  hook-status     Show graphify hook status.

Defaults:
  command: update
  target:  .

Examples:
  npm run graphify:update
  npm run graphify:watch
  npm run graphify:hook:install
  node scripts/update-graphify.mjs update . -- --force
`);
}
