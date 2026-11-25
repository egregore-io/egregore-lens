#!/usr/bin/env node
// CLI for the shared verifier: node vendor/codemirror-vim-core/verify.mjs <project-root>
// Exit 0 when the installed tree uses exactly the approved patched vim core;
// exit 4 with the reason otherwise. The checks live in verifier.mjs.
import path from "node:path";
import process from "node:process";
import { VimCoreVerificationError, verifyVimCoreInstall } from "./verifier.mjs";

const root = process.argv[2];
if (!root) {
  console.error("usage: node vendor/codemirror-vim-core/verify.mjs <project-root>");
  process.exit(4);
}
try {
  const { coreSha, corePath } = verifyVimCoreInstall(path.resolve(root));
  console.log(`vim core: OK, approved patched core ${coreSha} at ${corePath}`);
} catch (error) {
  if (!(error instanceof VimCoreVerificationError)) throw error;
  console.error(error.message);
  process.exit(4);
}
