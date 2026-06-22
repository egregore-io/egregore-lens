#!/usr/bin/env node
import { spawn } from "node:child_process";
import process from "node:process";

const pactreePath = process.env.LENS_RESOLVED_PACTREE_RUST_PATH;
if (!pactreePath) {
  process.stderr.write(
    "LENS_RESOLVED_PACTREE_RUST_PATH is required for the Tauri Cargo runner\n",
  );
  process.exit(1);
}

const child = spawn(
  "cargo",
  [
    "--config",
    `patch.crates-io.pactree.path=${JSON.stringify(pactreePath)}`,
    ...process.argv.slice(2),
  ],
  {
    stdio: "inherit",
    env: process.env,
  },
);

child.on("error", (error) => {
  process.stderr.write(`failed to start cargo: ${error.message}\n`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
