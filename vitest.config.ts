import path from "node:path";
import { defineConfig } from "vitest/config";
import { vimUnavailableFallback } from "./vite/vimCoreGuard";

// Isolated test config: reuses the "@/" source alias but NOT the app's dev
// plugins (react/tailwind/inspector), so pure logic suites (reducers, ports)
// run fast in a node environment. Component suites can opt into jsdom per-file.
export default defineConfig({
  // Tests run as a preview build; release behaviour is proven on the release
  // artifact and by passing previewBuild explicitly.
  define: { __LENS_EDITOR_PREVIEW__: "true", __LENS_EGREGORE_CHAT__: "true", __LENS_PANE_SPLITTING__: "true" },
  // A tree without vim still loads the editor in tests (vim's import yields a refusal module).
  plugins: [vimUnavailableFallback(), {
    // Node 22 has node:sqlite but leaves it out of its list of built-in modules, so Vite refuses it in jsdom suites.
    name: "sqlite-is-built-in",
    enforce: "pre",
    resolveId: id => id === "node:sqlite" ? { id, external: true } : null,
  }],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@lens/plugin": path.resolve(__dirname, "./src/plugin/index.ts"),
      "lucide-react": path.resolve(__dirname, "./src/ui/design/icons/lensIcons.ts"),
      "lucide-stock": path.resolve(__dirname, "./node_modules/lucide-react/dist/esm/lucide-react.mjs"),
    },
  },
  test: {
    include: [
      "src/**/*.test.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
      // Bundled plugins are self-contained folders with their own suites.
      "plugins/**/*.test.ts",
      "plugins/**/*.test.tsx",
      // Ocular smoke-suite runner helpers (pure node logic; the CDP runner
      // itself is exercised out-of-band against a live renderer).
      "tests/ocular/**/*.test.mjs",
      // Dev-only tooling helpers (pure node logic; nothing here spawns the
      // backend: the bridge is injected).
      "scripts/dev/**/*.test.mjs",
      // Dev-server config helpers (node-only, typed by tsconfig.node.json).
      "vite/**/*.test.ts",
      // The Lens-patched vim core: its refusal matrix, verifier and build-route guards.
      "vendor/codemirror-vim-core/test/**/*.test.ts",
    ],
    environment: "node",
    fileParallelism: false,
    globals: false,
  },
});
