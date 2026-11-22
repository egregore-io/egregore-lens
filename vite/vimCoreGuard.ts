import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Plugin } from "vite";
import {
  ADAPTER,
  CORE,
  VimCoreVerificationError,
  assertApprovedCoreFile,
  verifyVimCoreInstall,
} from "../vendor/codemirror-vim-core/verifier.mjs";

// Stops `vite` (dev server and build, so every Tauri and Electron bundling
// route) before any bundling unless the installed tree uses exactly the
// approved Lens-patched vim core, whichever package manager installed it.
//  - configResolved: the install itself (lock target and integrity, an npm
//    install of that lock, Node's resolution of the adapter's core, single
//    copies, no install scripts in the core);
//  - buildStart: Vite's own resolver (its browser/import path, aliases and
//    plugins included) must select the same approved core for the adapter.
export function vimCoreGuard(options: { root: string }): Plugin {
  const root = options.root;
  return {
    name: "lens-vim-core-guard",
    enforce: "pre",
    configResolved() {
      verifyVimCoreInstall(root);
    },
    async buildStart() {
      const importer = path.join(root, "index.html");
      const adapter = await this.resolve(ADAPTER, importer, { skipSelf: true });
      if (!adapter || adapter.external) throw new VimCoreVerificationError(`Vite cannot resolve ${ADAPTER}`);
      // A dev-server pre-bundle id is not a file; resolve the core from the
      // adapter's real entry file in that case.
      let adapterFile = adapter.id.split("?", 1)[0];
      if (adapterFile.includes(`${path.sep}.vite${path.sep}deps${path.sep}`) || adapterFile.includes("/.vite/deps/")) {
        adapterFile = realpathSync(createRequire(path.join(root, "package.json")).resolve(ADAPTER));
      }
      const core = await this.resolve(CORE, adapterFile, { skipSelf: true });
      if (!core || core.external) throw new VimCoreVerificationError(`Vite cannot resolve ${CORE} for the adapter`);
      assertApprovedCoreFile(realpathSync(core.id.split("?", 1)[0]), "the core Vite resolves for the adapter");
    },
  };
}
