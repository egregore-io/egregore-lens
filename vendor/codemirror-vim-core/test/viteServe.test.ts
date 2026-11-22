import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Plugin, type ViteDevServer } from "vite";
import { describe, expect, it } from "vitest";
import { vimCoreGuard } from "../../../vite/vimCoreGuard";
import { provenance } from "../verifier.mjs";
import { REPO } from "./fixtureTree";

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

  it("refuses a wrong core target in dev", async () => {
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
    await expect(
      withServer(serve({ cacheDir: mkdtempSync(path.join(tmpdir(), "lens-vim-serve-cache-")), plugins: [redirect] }), servedChain),
    ).rejects.toThrow(/unapproved core/);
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
