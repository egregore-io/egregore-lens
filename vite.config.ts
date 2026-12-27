import path from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { defineConfig, type HtmlTagDescriptor, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { inspectorPlugin } from "./src/ui/dev/inspector-plugin";
import { linkedPluginRoots } from "./vite/linkedPluginRoots";
import { VIM_PACKAGES, vimCoreGuard } from "./vite/vimCoreGuard";

const preserveLoggingBuild =
  process.env.VITE_LENS_PRESERVE_LOGGING === "1" ||
  process.env.LENS_PRESERVE_LOGGING === "1" ||
  process.env.LENS_BUILD_FLAVOR === "prealpha-dev";

/**
 * `entry.ts` dynamically imports `./main` so phone `/lens/` routes can
 * gate workbench connection before mounting React. Without preload hints, Vite
 * emits only `entry-*.js` in `dist/index.html`, causing a serial waterfall where
 * the browser waits for `index.html` -> `entry-*.js` -> `main-*.js` + `main-*.css`.
 * Inject `<link rel="modulepreload">` for `main` (and its static JS imports)
 * plus `<link rel="preload" as="style">` for its static CSS so the browser
 * fetches the boot graph in parallel while `entry.ts` executes.
 */
function lensBootPreloadPlugin(): Plugin {
  return {
    name: "lens-boot-preload",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        const bundle = ctx.bundle;
        if (!bundle) return html;

        const chunks = Object.values(bundle).filter(
          (item): item is Extract<typeof item, { type: "chunk" }> => item.type === "chunk",
        );
        const mainChunk =
          chunks.find((chunk) =>
            chunk.facadeModuleId?.replace(/\\/g, "/").endsWith("/src/app/main.tsx"),
          ) ?? chunks.find((chunk) => chunk.name === "main");
        if (!mainChunk) return html;

        const seenChunks = new Set<string>();
        const jsFiles: string[] = [];
        const cssFiles = new Set<string>();
        const queue = [mainChunk.fileName];

        while (queue.length > 0) {
          const fileName = queue.shift()!;
          if (seenChunks.has(fileName)) continue;
          seenChunks.add(fileName);
          const item = bundle[fileName];
          if (!item || item.type !== "chunk") continue;
          jsFiles.push(item.fileName);
          const importedCss = (item as { viteMetadata?: { importedCss?: Set<string> } })
            .viteMetadata?.importedCss;
          if (importedCss) {
            for (const cssFile of importedCss) {
              cssFiles.add(cssFile);
            }
          }
          for (const dep of item.imports) {
            if (!seenChunks.has(dep)) {
              queue.push(dep);
            }
          }
        }

        const tags: HtmlTagDescriptor[] = [];
        for (const jsFile of jsFiles) {
          const href = `./${jsFile}`;
          if (html.includes(href)) continue;
          tags.push({
            tag: "link",
            attrs: { rel: "modulepreload", crossorigin: true, href },
            injectTo: "head",
          });
        }
        for (const cssFile of cssFiles) {
          const href = `./${cssFile}`;
          if (html.includes(href)) continue;
          tags.push({
            tag: "link",
            attrs: { rel: "preload", as: "style", crossorigin: true, "data-lens-main-style": "", href },
            injectTo: "head",
          });
        }
        return { html, tags };
      },
    },
  };
}

function lensDevIdentityPlugin(): Plugin {
  const root = realpathSync(__dirname);
  return {
    name: "lens-dev-identity",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?", 1)[0] !== "/__lens_dev_identity") {
          next();
          return;
        }
        response.statusCode = 200;
        response.setHeader("content-type", "application/json; charset=utf-8");
        response.setHeader("cache-control", "no-store");
        response.end(JSON.stringify({ root, pid: process.pid }));
      });
    },
  };
}

// https://vitejs.dev/config/
// Editor preview features (vim) exist only in the dev server and the prealpha
// build. Release builds compile __LENS_EDITOR_PREVIEW__ to false, so the vim
// import is dead code and no vim chunk is emitted.
const developmentBuild = (command: string) =>
  command === "serve" || process.env.LENS_BUILD_FLAVOR === "prealpha-dev";

export default defineConfig(async ({ command }) => ({
  define: {
    __LENS_EDITOR_PREVIEW__: JSON.stringify(developmentBuild(command)),
    __LENS_EGREGORE_CHAT__: JSON.stringify(
      process.env.LENS_BUILD_FLAVOR !== "nexus" && developmentBuild(command) &&
        !(command === "build" && process.env.LENS_BUNDLE_NEXUS_DIR?.trim()),
    ),
    __LENS_PANE_SPLITTING__: JSON.stringify(
      command === "serve" || process.env.LENS_PANE_SPLITTING === "1",
    ),
    __LENS_VERSION__: JSON.stringify(
      JSON.parse(
        readFileSync(new URL("./package.json", import.meta.url), "utf8"),
      ).version ?? "dev",
    ),
  },
  base: "./",
  plugins: [
    vimCoreGuard({ root: realpathSync(__dirname) }),
    lensDevIdentityPlugin(),
    lensBootPreloadPlugin(),
    react(),
    inspectorPlugin(),
  ],
  build: {
    minify: preserveLoggingBuild ? false : "esbuild",
    sourcemap: preserveLoggingBuild,
  },

  // The vim adapter and its Lens-patched core are served as their real files
  // in dev, never pre-bundled, so the vim core guard verifies exactly what the
  // browser loads. Every other dependency keeps the default optimization.
  optimizeDeps: {
    exclude: VIM_PACKAGES,
  },

  resolve: {
    // CodeMirror and Lezer keep identity-bearing singletons (facets, state
    // fields, node props, highlight tags). A linked plugin that ships its own
    // copies (e.g. a vim keymap) must share Lens's, or two copies of
    // @codemirror/state break the editor.
    dedupe: [
      "react",
      "react-dom",
      "@codemirror/state",
      "@codemirror/view",
      "@codemirror/language",
      "@codemirror/commands",
      "@codemirror/search",
      "@codemirror/lang-markdown",
      "@lezer/common",
      "@lezer/highlight",
      "@lezer/markdown",
      "@lezer/lr",
    ],
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@lens/plugin": path.resolve(__dirname, "./src/plugin/index.ts"),
      // Lens's own icons under the stock names (src/ui/design/icons/lensIcons.ts).
      "lucide-react": path.resolve(__dirname, "./src/ui/design/icons/lensIcons.ts"),
      "lucide-stock": path.resolve(__dirname, "./node_modules/lucide-react/dist/esm/lucide-react.mjs"),
      react: path.resolve(__dirname, "./node_modules/react"),
      "react-dom": path.resolve(__dirname, "./node_modules/react-dom"),
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: Number(process.env.LENS_DEV_PORT || 1421),
    strictPort: true,
    fs: {
      allow: [
        path.resolve(__dirname),
        path.resolve(__dirname, "../Research/pretext"),
        ...linkedPluginRoots(path.resolve(__dirname, "plugins")),
      ],
    },
    watch: {
      // 3. tell vite to ignore backend/runtime files and standalone prototypes
      // that are edited outside the main app. Watching those makes Tauri reload
      // the active webview while async invokes are still in flight.
      ignored: [
        "**/.git/**",
        "**/.impeccable/**",
        "**/.venv/**",
        // Git worktrees under the repo are separate source roots. Polling
        // them multiplied one dev server into tens of thousands of stat jobs.
        "**/.worktrees/**",
        "**/dist/**",
        "**/node_modules/**",
        "**/prototypes/**",
        "**/src-tauri/**",
        "**/target/**",
      ],
      usePolling: process.env.LENS_VITE_USE_POLLING === "1",
      interval: Number(process.env.LENS_VITE_POLL_INTERVAL || 250),
    },
  },
}));
