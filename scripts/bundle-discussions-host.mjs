// Bundles the shared discussions for Electron's main process, which runs plain CommonJS.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function bundleDiscussionsHost(outfile = path.join(root, "electron", "sharedDiscussionsHost.bundle.cjs")) {
  await build({ entryPoints: [path.join(root, "src", "host", "main.ts")], outfile, bundle: true, platform: "node",
    format: "cjs", target: "node20", tsconfig: path.join(root, "tsconfig.json"), logLevel: "warning",
    // Only a window asks which extensions it has installed.
    external: ["@/plugin/*", "@/stores/extensions/*"] });
  return outfile;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await bundleDiscussionsHost();
