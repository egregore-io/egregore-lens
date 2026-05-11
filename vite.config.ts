import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { inspectorPlugin } from "./src/dev/inspector-plugin";

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss(), inspectorPlugin()],

  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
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
    watch: {
      // 3. tell vite to ignore backend/runtime files and standalone prototypes
      // that are edited outside the main app. Watching those makes Tauri reload
      // the active webview while async invokes are still in flight.
      ignored: ["**/src-tauri/**", "**/.venv/**", "**/prototypes/**"],
    },
  },
}));
