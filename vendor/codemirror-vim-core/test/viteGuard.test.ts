import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build, type Plugin } from "vite";
import { describe, expect, it } from "vitest";
import { VIM_PACKAGES, vimCoreGuard } from "../../../vite/vimCoreGuard";
import { REPO, fixtureTree } from "./fixtureTree";

// Real Vite production builds of committed entries inside the repository.
const fixture = (name: string) => path.join(REPO, "vendor/codemirror-vim-core/test/fixtures", name);
const REFUSAL_TEXT = "Lens does not use the system clipboard in Vim";

async function bundle(entry: string, options: { root?: string; previewBuild: boolean; extra?: Plugin[] }) {
  const output = await build({
    root: REPO,
    configFile: false,
    logLevel: "silent",
    optimizeDeps: { exclude: VIM_PACKAGES },
    plugins: [...(options.extra ?? []), vimCoreGuard({ root: options.root ?? REPO, previewBuild: options.previewBuild })],
    build: {
      write: false,
      minify: false,
      lib: { entry, formats: ["es"], fileName: "probe" },
      rollupOptions: { external: [/^@codemirror\//] },
    },
  });
  const outputs = Array.isArray(output) ? output : [output];
  return outputs.flatMap((o: any) => o.output).filter((c: any) => c.type === "chunk") as Array<{ fileName: string; code: string; isEntry: boolean; imports: string[]; dynamicImports: string[] }>;
}
const wrongCore = (): Plugin => {
  const dir = mkdtempSync(path.join(tmpdir(), "lens-vim-wrong-"));
  const wrong = path.join(dir, "vim.js");
  writeFileSync(wrong, "export function initVim() { return {}; }\n");
  return { name: "redirect-core", enforce: "pre", resolveId: (id) => (id === "@replit/codemirror-vim-core" ? wrong : null) };
};

describe("the vim core guard in production builds", () => {
  it("a preview build emits vim only as a lazy chunk, with the approved core, and none in the entry", async () => {
    const chunks = await bundle(fixture("lazy-entry.js"), { previewBuild: true });
    const entry = chunks.find((c) => c.isEntry)!;
    const vim = chunks.filter((c) => c.code.includes(REFUSAL_TEXT));
    expect(vim).toHaveLength(1);
    expect(vim[0].isEntry).toBe(false);
    expect(entry.imports).not.toContain(vim[0].fileName);
    expect(entry.dynamicImports).toContain(vim[0].fileName);
    expect(entry.code).not.toContain(REFUSAL_TEXT);
    expect(chunks.some((c) => c.code.includes("navigator.clipboard"))).toBe(false);
  }, 60000);

  it("refuses vim in the initial graph (a static import)", async () => {
    await expect(bundle(fixture("adapter-entry.js"), { previewBuild: true })).rejects.toThrow(/vim is in the initial graph/);
  }, 60000);

  it("refuses a release bundle that contains vim", async () => {
    await expect(bundle(fixture("lazy-entry.js"), { previewBuild: false })).rejects.toThrow(/release bundle contains vim/);
  }, 60000);

  it("does not block an unrelated release build, even on an unverified install", async () => {
    const root = fixtureTree();
    mkdirSync(path.join(root, "node_modules/.pnpm"));
    const chunks = await bundle(fixture("plain-entry.js"), { root, previewBuild: false });
    expect(chunks.length).toBeGreaterThan(0);
  }, 60000);

  it("refuses a preview build whose adapter core resolves elsewhere", async () => {
    await expect(bundle(fixture("lazy-entry.js"), { previewBuild: true, extra: [wrongCore()] })).rejects.toThrow(/unapproved core/);
  }, 60000);

  it("stops a preview build before bundling (no module transformed) when the install does not verify", async () => {
    const root = fixtureTree();
    mkdirSync(path.join(root, "node_modules/.pnpm"));
    let transformed = 0;
    const probe: Plugin = { name: "probe", transform() { transformed += 1; return null; } };
    await expect(bundle(fixture("lazy-entry.js"), { root, previewBuild: true, extra: [probe] })).rejects.toThrow(/not an npm install/);
    expect(transformed).toBe(0);
  }, 60000);
});
