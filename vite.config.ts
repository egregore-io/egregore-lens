import path from "node:path";
import { readFileSync, realpathSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { inspectorPlugin } from "./src/ui/dev/inspector-plugin";

const preserveLoggingBuild =
  process.env.VITE_LENS_PRESERVE_LOGGING === "1" ||
  process.env.LENS_PRESERVE_LOGGING === "1" ||
  process.env.LENS_BUILD_FLAVOR === "prealpha-dev";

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
export default defineConfig(async () => ({
  define: {
    __LENS_VERSION__: JSON.stringify(
      JSON.parse(
        readFileSync(new URL("./package.json", import.meta.url), "utf8"),
      ).version ?? "dev",
    ),
  },
  base: "./",
  plugins: [lensDevIdentityPlugin(), react(), inspectorPlugin()],
  build: {
    minify: preserveLoggingBuild ? false : "esbuild",
    sourcemap: preserveLoggingBuild,
  },

  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@lens/plugin": path.resolve(__dirname, "./src/plugin/index.ts"),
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
