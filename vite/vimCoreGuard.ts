import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";
import {
  ADAPTER,
  CORE,
  VimCoreVerificationError,
  assertApprovedCoreFile,
  verifyVimCoreInstall,
} from "../vendor/codemirror-vim-core/verifier.mjs";

// Both vim packages are served as their real installed files in dev, never
// pre-bundled into Vite's dependency cache, so what the browser loads is the
// file this guard checks. vite.config.ts uses this list in optimizeDeps.exclude.
export const VIM_PACKAGES = [ADAPTER, CORE];

const fileOf = (id: string) => id.split("?", 1)[0];

// Stops `vite` (dev server and build, so every Tauri and Electron bundling
// route) unless the installed tree uses exactly the approved Lens-patched vim
// core, whichever package manager installed it:
//  - configResolved: the install itself (verifyVimCoreInstall) and, for the
//    dev server, that both vim packages are excluded from pre-bundling;
//  - buildStart: Vite's own resolver, aliases and plugins included, maps the
//    adapter to its installed file and the adapter's core to the approved file;
//  - transform of the adapter (what the browser or the bundle actually gets):
//    the same resolution is checked again where its core import is rewritten.
export function vimCoreGuard(options: { root: string }): Plugin {
  const root = options.root;
  let adapterDir = "";
  const resolveCoreFor = async (
    context: { resolve: (source: string, importer?: string, options?: { skipSelf?: boolean }) => Promise<{ id: string; external?: boolean | "absolute" | "relative" } | null> },
    importer: string,
  ) => {
    const core = await context.resolve(CORE, importer, { skipSelf: true });
    if (!core || core.external) throw new VimCoreVerificationError(`Vite cannot resolve ${CORE} for the adapter`);
    const file = fileOf(core.id);
    if (!existsSync(file)) throw new VimCoreVerificationError(`Vite resolves ${CORE} to ${core.id}, which is not an installed file`);
    assertApprovedCoreFile(realpathSync(file), "the core Vite serves for the adapter");
  };
  return {
    name: "lens-vim-core-guard",
    enforce: "pre",
    configResolved(config) {
      verifyVimCoreInstall(root);
      adapterDir = realpathSync(path.join(root, "node_modules", ...ADAPTER.split("/")));
      if (config.command === "serve") {
        const excluded = config.optimizeDeps.exclude ?? [];
        for (const name of VIM_PACKAGES) {
          if (!excluded.includes(name)) {
            throw new VimCoreVerificationError(`${name} must be excluded from dev pre-bundling (optimizeDeps.exclude) so the served core can be verified`);
          }
        }
      }
    },
    async buildStart() {
      const adapter = await this.resolve(ADAPTER, path.join(root, "index.html"), { skipSelf: true });
      if (!adapter || adapter.external) throw new VimCoreVerificationError(`Vite cannot resolve ${ADAPTER}`);
      const adapterFile = fileOf(adapter.id);
      if (!existsSync(adapterFile) || !realpathSync(adapterFile).startsWith(adapterDir + path.sep)) {
        throw new VimCoreVerificationError(`Vite resolves ${ADAPTER} to ${adapter.id}, not its installed file`);
      }
      await resolveCoreFor(this, realpathSync(adapterFile));
    },
    async transform(_code, id) {
      const file = fileOf(id);
      if (existsSync(file) && realpathSync(file).startsWith(adapterDir + path.sep)) {
        await resolveCoreFor(this, file);
      }
      return null;
    },
  };
}
