import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { inspectorPlugin } from "./src/ui/dev/inspector-plugin";

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss(), inspectorPlugin()],

  resolve: {
    dedupe: ["react", "react-dom"],
    alias: {
      "@": path.resolve(__dirname, "./src"),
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
        path.resolve(__dirname, "../../tests/react-pretext"),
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
