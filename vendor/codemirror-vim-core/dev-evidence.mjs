#!/usr/bin/env node
// Dev-server evidence for a project tree, on its real vite.config.ts
// (middleware mode, no websocket, watcher or dependency discovery):
//   node vendor/codemirror-vim-core/dev-evidence.mjs <project-root>
// Prints whether the editor's modules transform, and what a request of vim
// (the import in src/ui/features/editor/vim.ts) actually serves: the approved
// patched core, or the refusal module and its reason.
import path from "node:path";
import process from "node:process";
import { createServer } from "vite";

const root = path.resolve(process.argv[2] ?? ".");
const server = await createServer({
  configFile: path.join(root, "vite.config.ts"),
  root,
  logLevel: "silent",
  appType: "custom",
  optimizeDeps: { noDiscovery: true, entries: [] },
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
});
try {
  const viewer = await server.transformRequest("/src/ui/features/editor/CodeMirrorViewer.tsx");
  console.log(`dev: editor module transforms: ${viewer && viewer.code.length > 0 ? "yes" : "NO"}`);
  const loader = await server.transformRequest("/src/ui/features/editor/vim.ts");
  const url = [...loader.code.matchAll(/import\(\s*["']([^"']+)["']/g)].map((m) => m[1])[0];
  console.log(`dev: vim.ts lazily imports ${url}`);
  const served = await server.transformRequest(url.replace(/^\/@id\/__x00__/, "\0"));
  if (served.code.includes("Vim keys are unavailable")) {
    console.log(`dev: requesting vim serves the REFUSAL module: ${served.code.match(/Vim keys are unavailable: [^"\\]*/)?.[0]}`);
  } else {
    const coreUrl = [...served.code.matchAll(/["'](\/[^"']+)["']/g)].map((m) => m[1]).find((u) => u.includes("/@replit/codemirror-vim-core/"));
    const core = coreUrl ? await server.transformRequest(coreUrl) : null;
    const patched = core?.code.includes("Lens does not use the system clipboard in Vim");
    console.log(`dev: requesting vim serves the adapter, whose core is ${patched ? "the APPROVED patched core" : "NOT the approved core"} (${coreUrl})`);
  }
} finally {
  await server.close();
}
