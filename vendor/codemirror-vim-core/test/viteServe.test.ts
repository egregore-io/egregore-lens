import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Plugin, type ViteDevServer } from "vite";
import { describe, expect, it } from "vitest";
import { VIM_PACKAGES, installedAdapterEntry, refusalModule, vimCoreGuard, vimUnavailableFallback } from "../../../vite/vimCoreGuard";
import { provenance } from "../verifier.mjs";
import { REPO, fixtureTree } from "./fixtureTree";

// A real dev server (middleware mode, no websocket or watcher) on the actual
// vite.config.ts. What the browser would receive is followed import by import:
// the entry, the adapter URL it imports, the core URL the adapter imports, and
// the core module served.
const ENTRY_URL = "/vendor/codemirror-vim-core/test/fixtures/adapter-entry.js";

// The dependency optimizer stays on (discovery included); its scan is pointed
// at the fixture entry instead of the whole app, so a fresh cache is quick.
function serve(options: { cacheDir?: string; plugins?: Plugin[] } = {}) {
  return createServer({
    configFile: path.join(REPO, "vite.config.ts"),
    root: REPO,
    ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
    logLevel: "silent",
    appType: "custom",
    optimizeDeps: { entries: [ENTRY_URL.slice(1)] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    plugins: options.plugins ?? [],
  });
}
function importedUrl(code: string, marker: string) {
  const found = [...code.matchAll(/["'](\/[^"']+)["']/g)].map((m) => m[1]).find((url) => url.includes(marker));
  if (!found) throw new Error(`no import containing ${marker}`);
  return found;
}
async function servedChain(server: ViteDevServer) {
  const entry = await server.transformRequest(ENTRY_URL);
  const adapterUrl = importedUrl(entry!.code, "/@replit/codemirror-vim/");
  const adapter = await server.transformRequest(adapterUrl);
  const coreUrl = importedUrl(adapter!.code, "/@replit/codemirror-vim-core/");
  const core = await server.transformRequest(coreUrl);
  const coreModule = await server.moduleGraph.getModuleByUrl(coreUrl);
  return { adapterUrl, coreUrl, coreCode: core!.code, coreFile: coreModule!.file! };
}
function expectApprovedServed(chain: Awaited<ReturnType<typeof servedChain>>) {
  expect(chain.adapterUrl).not.toContain("/.vite/");
  expect(chain.adapterUrl).toContain("/node_modules/@replit/codemirror-vim/");
  expect(chain.coreUrl).toContain("/node_modules/@replit/codemirror-vim-core/vim.js");
  const sha = createHash("sha256").update(readFileSync(realpathSync(chain.coreFile))).digest("hex");
  expect(sha).toBe(provenance().output.vimJsSha256);
  expect(chain.coreCode).toContain("Lens does not use the system clipboard in Vim");
  expect(chain.coreCode).not.toContain("navigator.clipboard");
}
// The optimizer finished on this cache (its metadata is written), and nothing
// of vim was pre-bundled into it.
async function expectNoVimInDepsCache(cacheDir: string) {
  const metadata = path.join(cacheDir, "deps", "_metadata.json");
  for (let waited = 0; !existsSync(metadata) && waited < 30000; waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  expect(existsSync(metadata)).toBe(true);
  const optimized = Object.keys(JSON.parse(readFileSync(metadata, "utf8")).optimized ?? {});
  expect(optimized.length).toBeGreaterThan(0);
  expect(optimized.filter((name) => name.startsWith("@replit/codemirror-vim"))).toEqual([]);
  const files = readdirSync(path.join(cacheDir, "deps"));
  expect(files.filter((name) => name.includes("codemirror-vim") || name.includes("codemirror_vim"))).toEqual([]);
}
async function withServer<T>(
  server: Promise<ViteDevServer>,
  run: (s: ViteDevServer) => Promise<T>,
  cacheDir?: string,
) {
  const s = await server;
  try {
    const result = await run(s);
    if (cacheDir) await expectNoVimInDepsCache(cacheDir);
    return result;
  } finally {
    await s.close();
  }
}

describe("the Vite vim core guard (real dev server)", () => {
  const cacheDir = mkdtempSync(path.join(tmpdir(), "lens-vim-serve-cache-"));

  it("serves the approved core on a FRESH non-default cacheDir", async () => {
    expect(readdirSync(cacheDir)).toEqual([]);
    expectApprovedServed(await withServer(serve({ cacheDir }), servedChain, cacheDir));
  }, 120000);

  it("serves the approved core on the same cacheDir REUSED", async () => {
    expect(existsSync(path.join(cacheDir, "deps", "_metadata.json"))).toBe(true);
    expectApprovedServed(await withServer(serve({ cacheDir }), servedChain, cacheDir));
  }, 120000);

  it("serves the approved core on the default cacheDir", async () => {
    expectApprovedServed(await withServer(serve(), servedChain, path.join(REPO, "node_modules", ".vite")));
  }, 120000);

  it("vim off: the editor's own modules transform and no vim module is loaded", async () => {
    // Discovery off: transforming the editor would otherwise start optimizing every app dependency.
    const quiet = createServer({
      configFile: path.join(REPO, "vite.config.ts"),
      root: REPO,
      logLevel: "silent",
      appType: "custom",
      cacheDir: mkdtempSync(path.join(tmpdir(), "lens-vim-serve-cache-")),
      optimizeDeps: { noDiscovery: true, entries: [] },
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    });
    await withServer(quiet, async (server) => {
      const viewer = await server.transformRequest("/src/ui/features/editor/CodeMirrorViewer.tsx");
      const vimFile = await server.transformRequest("/src/ui/features/editor/vim.ts");
      expect(viewer!.code.length).toBeGreaterThan(0);
      expect(vimFile!.code).toMatch(/import\(\s*["'][^"']*@replit\/codemirror-vim/);
      const adapter = server.moduleGraph.getModuleById(installedAdapterEntry(REPO));
      expect(adapter?.transformResult ?? null).toBeNull();
    });
  }, 120000);

  it("a wrong core target is refused when vim is requested: the adapter request gets the refusal module", async () => {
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
    await withServer(serve({ cacheDir: mkdtempSync(path.join(tmpdir(), "lens-vim-serve-cache-")), plugins: [redirect] }), async (server) => {
      const entry = await server.transformRequest(ENTRY_URL);
      const adapter = await server.transformRequest(importedUrl(entry!.code, "/@replit/codemirror-vim/"));
      expect(adapter!.code).toContain("Vim keys are unavailable");
      expect(adapter!.code).toMatch(/unapproved core/);
      expect(adapter!.code).not.toContain("initVim");
    });
  }, 120000);

  // A dev server whose guard root is an unverified install (a pnpm marker) or
  // a tree without vim: it starts, the editor transforms, and only a request
  // of vim itself gets the refusal module (adapter and direct core requests).
  function bareServer(guardRoot: string, root = REPO) {
    return createServer({
      configFile: false,
      root,
      logLevel: "silent",
      appType: "custom",
      cacheDir: mkdtempSync(path.join(tmpdir(), "lens-vim-serve-cache-")),
      optimizeDeps: { exclude: VIM_PACKAGES, noDiscovery: true },
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
      plugins: [vimCoreGuard({ root: guardRoot, previewBuild: true })],
    });
  }

  it("an unverified install: the server starts, and adapter and direct core requests get the refusal module", async () => {
    const guardRoot = fixtureTree();
    mkdirSync(path.join(guardRoot, "node_modules/.pnpm"));
    await withServer(bareServer(guardRoot), async (server) => {
      const lazy = await server.transformRequest("/vendor/codemirror-vim-core/test/fixtures/lazy-entry.js");
      expect(lazy!.code).toContain("import(");
      const adapter = await server.transformRequest("/node_modules/@replit/codemirror-vim/dist/index.js");
      expect(adapter!.code).toContain("Vim keys are unavailable");
      expect(adapter!.code).toMatch(/not an npm install/);
      const core = await server.transformRequest("/node_modules/@replit/codemirror-vim-core/vim.js");
      expect(core!.code).toContain("Vim keys are unavailable");
      expect(core!.code).not.toContain("initVim");
    });
  }, 120000);

  it("a tree without vim: the lazy import still transforms, and requesting it gives the refusal module", async () => {
    const bare = mkdtempSync(path.join(tmpdir(), "lens-vim-missing-"));
    writeFileSync(path.join(bare, "entry.js"), 'export const loadVim = () => import("@replit/codemirror-vim");\n');
    writeFileSync(path.join(bare, "package.json"), JSON.stringify({ name: "missing-vim", private: true }));
    await withServer(bareServer(bare, bare), async (server) => {
      const entry = await server.transformRequest("/entry.js");
      const url = [...entry!.code.matchAll(/import\(\s*["']([^"']+)["']/g)].map((m) => m[1])[0];
      expect(url).toContain("lens-vim-unavailable");
      // The dev server's request middleware unwraps /@id/__x00__ to the virtual id.
      const refused = await server.transformRequest(url.replace(/^\/@id\/__x00__/, "\0"));
      expect(refused!.code).toContain("Vim keys are unavailable");
      expect(refused!.code).toMatch(/not installed in this tree/);
    });
  }, 120000);

  it("the editor's refusal fixture is exactly what the guard serves", () => {
    const fixture = readFileSync(path.join(REPO, "src/ui/features/editor/__fixtures__/vimRefused.js"), "utf8");
    expect(fixture).toBe(refusalModule("vim core: node_modules has .pnpm: not an npm install; the supported install is npm ci"));
  });

  it("the test-runner fallback (no guard) also turns a missing vim into the refusal module", async () => {
    const bare = mkdtempSync(path.join(tmpdir(), "lens-vim-missing-"));
    writeFileSync(path.join(bare, "entry.js"), 'export const loadVim = () => import("@replit/codemirror-vim");\n');
    writeFileSync(path.join(bare, "package.json"), JSON.stringify({ name: "missing-vim", private: true }));
    const server = createServer({
      configFile: false,
      root: bare,
      logLevel: "silent",
      appType: "custom",
      cacheDir: mkdtempSync(path.join(tmpdir(), "lens-vim-serve-cache-")),
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
      plugins: [vimUnavailableFallback()],
    });
    await withServer(server, async (s) => {
      const entry = await s.transformRequest("/entry.js");
      const url = [...entry!.code.matchAll(/import\(\s*["']([^"']+)["']/g)].map((m) => m[1])[0];
      const refused = await s.transformRequest(url.replace(/^\/@id\/__x00__/, "\0"));
      expect(refused!.code).toMatch(/Vim keys are unavailable: @replit\/codemirror-vim is not installed in this tree/);
    });
  }, 120000);

  it("refuses to serve when the vim packages are not excluded from pre-bundling", async () => {
    await expect(
      createServer({
        configFile: false,
        root: REPO,
        logLevel: "silent",
        appType: "custom",
        cacheDir: mkdtempSync(path.join(tmpdir(), "lens-vim-serve-cache-")),
        server: { middlewareMode: true, hmr: false, ws: false, watch: null },
        plugins: [vimCoreGuard({ root: REPO })],
      }).then((s) => s.close()),
    ).rejects.toThrow(/must be excluded from dev pre-bundling/);
  }, 120000);
});
