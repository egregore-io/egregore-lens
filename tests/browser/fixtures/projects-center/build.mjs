// Builds the fixture page into a folder. Run it alone with a folder as its
// argument, or let a check build into a folder of its own.
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const root = fileURLToPath(new URL("../../../../", import.meta.url));

// The page stands alone here: the workbench's navigation is not mounted.
const standalone = {
  name: "standalone-navigation", enforce: "pre",
  transform: (code, id) => id.endsWith("NavigationProvider.tsx")
    ? code.replace('throw new Error("useNavigation must be used within a NavigationProvider")', "return { to: () => {} } as never") : undefined,
};

export const buildProjectsCenter = out => build({
  configFile: false, root: join(root, "tests/browser/fixtures/projects-center"), base: "./", publicDir: join(root, "public"),
  logLevel: "error", plugins: [standalone, react()],
  resolve: { alias: {
    "@": join(root, "src"), "@lens/plugin": join(root, "src/plugin/index.ts"),
    "lucide-react": join(root, "src/ui/design/icons/lensIcons.ts"),
    "lucide-stock": join(root, "node_modules/lucide-react/dist/esm/lucide-react.mjs"),
  } },
  define: { __LENS_VERSION__: JSON.stringify("fixture"), __LENS_EDITOR_PREVIEW__: "true", __LENS_EGREGORE_CHAT__: "true", __LENS_PANE_SPLITTING__: "true" },
  build: { outDir: out, emptyOutDir: true, minify: false, target: "esnext", reportCompressedSize: false, chunkSizeWarningLimit: 1e9 },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) await buildProjectsCenter(resolve(process.argv[2]));
