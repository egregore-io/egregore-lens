import { defineConfig } from "vitest/config";

// Runs only this package's tests, from the repository root, against the
// installed node_modules: npx vitest run --config vendor/codemirror-vim-core/vitest.config.ts
export default defineConfig({
  test: { environment: "jsdom", include: ["vendor/codemirror-vim-core/test/**/*.test.ts"] },
});
