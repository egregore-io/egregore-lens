import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build, type Plugin } from "vite";
import { describe, expect, it } from "vitest";
import { vimCoreGuard } from "../../../vite/vimCoreGuard";
import { REPO, fixtureTree } from "./fixtureTree";

// A real Vite build of a committed entry that imports the adapter (inside the
// repository, so it resolves through the project's node_modules). The core is
// bundled, so the output shows which core Vite's own resolver selected.
const ENTRY = path.join(REPO, "vendor/codemirror-vim-core/test/fixtures/adapter-entry.js");
async function bundle(root: string, extra: Plugin[] = []) {
  const output = await build({
    root: REPO,
    configFile: false,
    logLevel: "silent",
    plugins: [...extra, vimCoreGuard({ root })],
    build: {
      write: false,
      minify: false,
      lib: { entry: ENTRY, formats: ["es"], fileName: "probe" },
      rollupOptions: { external: [/^@codemirror\//] },
    },
  });
  const outputs = Array.isArray(output) ? output : [output];
  return outputs.flatMap((o: any) => o.output).map((chunk: any) => chunk.code ?? "").join("\n");
}

describe("the Vite vim core guard (real build)", () => {
  it("builds with the approved patched core bundled for the adapter", async () => {
    const code = await bundle(REPO);
    expect(code).toContain("Lens does not use the system clipboard in Vim");
    expect(code).not.toContain("navigator.clipboard");
  }, 60000);

  it("refuses when Vite would resolve the adapter's core to another file", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lens-vim-wrong-"));
    const wrong = path.join(dir, "vim.js");
    writeFileSync(wrong, "export function initVim() { return {}; }\n");
    const redirect: Plugin = {
      name: "redirect-core",
      enforce: "pre",
      resolveId(id) {
        return id === "@replit/codemirror-vim-core" ? wrong : null;
      },
    };
    await expect(bundle(REPO, [redirect])).rejects.toThrow(/unapproved core/);
  }, 60000);

  it("stops before bundling (no module transformed) when the install does not verify", async () => {
    const root = fixtureTree();
    mkdirSync(path.join(root, "node_modules/.pnpm"));
    let transformed = 0;
    const probe: Plugin = { name: "probe", transform() { transformed += 1; return null; } };
    await expect(bundle(root, [probe])).rejects.toThrow(/not an npm install/);
    expect(transformed).toBe(0);
  }, 60000);
});
