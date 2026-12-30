// Bundles the shared discussions for Electron's main process, which runs plain CommonJS.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// `./theme.css?raw` is the text of the file, as in the window.
const rawText = { name: "raw-text", setup({ onResolve, onLoad }) {
  onResolve({ filter: /\?raw$/ }, ({ path: wanted, resolveDir }) => ({ path: path.resolve(resolveDir, wanted.slice(0, -4)), namespace: "raw-text" }));
  onLoad({ filter: /.*/, namespace: "raw-text" }, async ({ path: file }) => ({ contents: await readFile(file, "utf8"), loader: "text", watchFiles: [file] }));
} };

export async function bundleDiscussionsHost(outfile = path.join(root, "electron", "sharedDiscussionsHost.bundle.cjs")) {
  await build({ entryPoints: [path.join(root, "src", "host", "main.ts")], outfile, bundle: true, platform: "node",
    format: "cjs", target: "node20", tsconfig: path.join(root, "tsconfig.json"), logLevel: "warning",
    plugins: [rawText],
    // Only a window asks which extensions it has installed.
    external: ["@/plugin/*", "@/stores/extensions/*"] });
  return outfile;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await bundleDiscussionsHost();
