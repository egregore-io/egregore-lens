import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { OutputBundle, OutputChunk } from "rollup";
import type { Plugin } from "vite";
import {
  ADAPTER,
  CORE,
  VimCoreVerificationError,
  assertApprovedCoreFile,
  verifyVimCoreInstall,
} from "../vendor/codemirror-vim-core/verifier.mjs";

// Both vim packages are served as their real installed files in dev, never
// pre-bundled; vite.config.ts uses this list in optimizeDeps.exclude.
export const VIM_PACKAGES = [ADAPTER, CORE];

const fileOf = (id: string) => id.split("?", 1)[0];
const UNAVAILABLE = "\0lens-vim-unavailable:";
const inside = (file: string, dir: string) => dir !== "" && (file === dir || file.startsWith(dir + path.sep));
// What the browser gets instead of vim when vim cannot be verified: a module
// that throws as it runs, with the reason, so only the importer's own failure
// handling sees it (the editor shows the reason and how to recover). Never
// the vim code, never a stock fallback.
export const refusalModule = (reason: string) =>
  `throw new Error(${JSON.stringify(`Vim keys are unavailable: ${reason}`)});\nexport {};\n`;

type Resolver = {
  resolve: (source: string, importer?: string, options?: { skipSelf?: boolean }) => Promise<{ id: string; external?: boolean | "absolute" | "relative" } | null>;
};

// The vim core guard, for the Lens app's Vite config only (the one module graph
// that can contain vim, through src/ui/features/editor/vim.ts).
//  - Dev server: nothing is checked at startup. When a vim module is actually
//    requested (the user opted in, or a direct request), the install and the
//    adapter -> core path Vite serves are verified first; if they fail, the
//    request gets a refusal module. A tree without vim still serves the editor.
//  - Production build (default previewBuild = true): strict. The install and
//    the adapter -> core path are verified before bundling, and the bundle must
//    keep vim out of the initial graph with the approved core in its lazy chunk.
//  - Explicitly opted-out build (previewBuild = false): no vim module may be in
//    the bundle at all.
export function vimCoreGuard(options: { root: string; previewBuild?: boolean }): Plugin {
  const { root, previewBuild = true } = options;
  let command: "serve" | "build" = "build";
  let adapterDir = "";
  let coreDir = "";
  const installedDir = (name: string) => {
    const dir = path.join(root, "node_modules", ...name.split("/"));
    return existsSync(dir) ? realpathSync(dir) : "";
  };
  const resolveCoreFor = async (context: Resolver, importer: string) => {
    const core = await context.resolve(CORE, importer, { skipSelf: true });
    if (!core || core.external) throw new VimCoreVerificationError(`Vite cannot resolve ${CORE} for the adapter`);
    const file = fileOf(core.id);
    if (!existsSync(file)) throw new VimCoreVerificationError(`Vite resolves ${CORE} to ${core.id}, which is not an installed file`);
    assertApprovedCoreFile(realpathSync(file), "the core Vite serves for the adapter");
  };
  const verifyServedPath = async (context: Resolver) => {
    verifyVimCoreInstall(root);
    const adapter = await context.resolve(ADAPTER, path.join(root, "index.html"), { skipSelf: true });
    if (!adapter || adapter.external) throw new VimCoreVerificationError(`Vite cannot resolve ${ADAPTER}`);
    const adapterFile = fileOf(adapter.id);
    if (!existsSync(adapterFile) || !inside(realpathSync(adapterFile), adapterDir)) {
      throw new VimCoreVerificationError(`Vite resolves ${ADAPTER} to ${adapter.id}, not its installed file`);
    }
    await resolveCoreFor(context, realpathSync(adapterFile));
  };
  // A vim module is any file of either package, wherever it is installed
  // (this tree, another root, a pnpm store), or the missing-vim stand-in.
  const VIM_PATH = /[\\/]@replit[\\/]codemirror-vim(-core)?[\\/]/;
  const isVimModule = (id: string) => {
    if (id.startsWith(UNAVAILABLE)) return true;
    const file = fileOf(id);
    if (VIM_PATH.test(file)) return true;
    return existsSync(file) && VIM_PATH.test(realpathSync(file));
  };

  return {
    name: "lens-vim-core-guard",
    enforce: "pre",
    configResolved(config) {
      command = config.command;
      adapterDir = installedDir(ADAPTER);
      coreDir = installedDir(CORE);
      if (command === "serve") {
        const excluded = config.optimizeDeps.exclude ?? [];
        for (const name of VIM_PACKAGES) {
          if (!excluded.includes(name)) {
            throw new VimCoreVerificationError(`${name} must be excluded from dev pre-bundling (optimizeDeps.exclude) so the served core can be verified`);
          }
        }
      } else if (previewBuild) {
        verifyVimCoreInstall(root);
      }
    },
    async buildStart() {
      if (command === "build" && previewBuild) await verifyServedPath(this);
    },
    async resolveId(source, importer) {
      if (source.startsWith(UNAVAILABLE)) return source;
      if (source !== ADAPTER && source !== CORE) return null;
      const resolved = await this.resolve(source, importer, { skipSelf: true });
      if (resolved) return null;
      // Not installed here: importers still transform; only a real request of
      // vim gets the refusal module.
      return `${UNAVAILABLE}${source}`;
    },
    async load(id) {
      if (id.startsWith(UNAVAILABLE)) {
        const reason = `${id.slice(UNAVAILABLE.length)} is not installed in this tree`;
        if (command === "build" && previewBuild) throw new VimCoreVerificationError(reason);
        return refusalModule(reason);
      }
      // Dev only: a build is checked before bundling (buildStart) and after
      // (generateBundle), so it never serves a module to verify.
      if (command !== "serve" || !isVimModule(id)) return null;
      try {
        await verifyServedPath(this);
      } catch (error) {
        return refusalModule(error instanceof Error ? error.message : String(error));
      }
      return null;
    },
    generateBundle(_output, bundle: OutputBundle) {
      const chunks = Object.values(bundle).filter((item): item is OutputChunk => item.type === "chunk");
      const vimChunks = chunks.filter((chunk) => chunk.moduleIds.some(isVimModule));
      if (!previewBuild) {
        if (vimChunks.length > 0) throw new VimCoreVerificationError(`a release bundle contains vim: ${vimChunks.map((c) => c.fileName).join(", ")}`);
        return;
      }
      // Vim only in lazily loaded chunks: never in an entry or anything an entry statically imports.
      const initial = new Set<string>();
      const visit = (fileName: string) => {
        if (initial.has(fileName)) return;
        initial.add(fileName);
        const chunk = bundle[fileName];
        if (chunk && chunk.type === "chunk") chunk.imports.forEach(visit);
      };
      chunks.filter((chunk) => chunk.isEntry).forEach((chunk) => visit(chunk.fileName));
      for (const chunk of vimChunks) {
        if (initial.has(chunk.fileName)) throw new VimCoreVerificationError(`vim is in the initial graph (${chunk.fileName})`);
      }
      // The core bundled for the adapter is the approved file.
      for (const chunk of vimChunks) {
        for (const id of chunk.moduleIds) {
          const file = fileOf(id);
          if (existsSync(file) && /[\\/]@replit[\\/]codemirror-vim-core[\\/]/.test(realpathSync(file))) {
            assertApprovedCoreFile(realpathSync(file), "the bundled vim core");
          }
        }
      }
    },
  };
}

// Resolves the adapter's installed entry without Vite (used by tests).
export function installedAdapterEntry(root: string): string {
  return realpathSync(createRequire(path.join(root, "package.json")).resolve(ADAPTER));
}

// For other Vite-based configs that load the editor (vitest): a tree without
// vim still loads the editor; only importing vim yields the refusal module.
// It checks nothing else, because these configs never bundle or serve vim.
export function vimUnavailableFallback(): Plugin {
  return {
    name: "lens-vim-unavailable-fallback",
    enforce: "pre",
    async resolveId(source, importer) {
      if (source.startsWith(UNAVAILABLE)) return source;
      if (source !== ADAPTER && source !== CORE) return null;
      const resolved = await this.resolve(source, importer, { skipSelf: true });
      return resolved ? null : `${UNAVAILABLE}${source}`;
    },
    load(id) {
      return id.startsWith(UNAVAILABLE) ? refusalModule(`${id.slice(UNAVAILABLE.length)} is not installed in this tree`) : null;
    },
  };
}
