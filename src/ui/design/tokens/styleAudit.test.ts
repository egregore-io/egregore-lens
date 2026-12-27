import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

interface StyleAuditFinding {
  scope: "production" | "test";
  category: string;
  file: string;
  line: number | null;
  message: string;
}

interface StyleAuditResult {
  ok: boolean;
  auditedRoots: string[];
  productionFindings: StyleAuditFinding[];
  testFindings: StyleAuditFinding[];
  ratchetSummary: { files: number; utilities: number };
}

interface StyleAuditModule {
  hasFixedSizeTypography(line: string, extension: string): boolean;
  isTestFile(relativeFile: string): boolean;
  runStyleAudit(repoRoot?: string, options?: { updateBaseline?: boolean }): StyleAuditResult;
}

interface GateRunModule {
  runGates(
    gates: Array<{ id: string; command: string; args: string[] }>,
    options?: { cwd?: string; stdio?: "inherit" | "pipe" },
  ): {
    ok: boolean;
    results: Array<{ id: string; ok: boolean; exitCode: number; error: string | null }>;
  };
}

const repoRoot = process.cwd();
const loadStyleAudit = async (): Promise<StyleAuditModule> =>
  (await import(pathToFileURL(path.join(repoRoot, "scripts/check-ui-styles.mjs")).href)) as StyleAuditModule;
const loadGateRunner = async (): Promise<GateRunModule> =>
  (await import(pathToFileURL(path.join(repoRoot, "scripts/run-ui-gates.mjs")).href)) as GateRunModule;

function makeTempRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "lens-style-audit-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

function baseRegistry(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify(
    {
      auditRoots: ["src", "plugins/lens.demo/ui"],
      foundationRoots: ["src/ui/design/foundations"],
      legacySemanticAliasRoots: ["src", "plugins/lens.demo/ui"],
      legacySemanticAliases: ["primary", "background"],
      literalStyleAllowNote: "lens-style-allow",
      tokens: [
        {
          name: "--lens-text-primary",
          kind: "color",
          source: "foundation",
          foundationFiles: ["src/ui/design/foundations/tokens.css"],
          appearanceKeys: [],
          runtimeWriter: false,
          aliases: [],
          consumerScope: "app-wide",
        },
        {
          name: "--lens-text-sm",
          kind: "size",
          source: "foundation",
          foundationFiles: ["src/ui/design/foundations/tokens.css"],
          appearanceKeys: [],
          runtimeWriter: false,
          aliases: [],
          consumerScope: "app-wide",
        },
      ],
      ...overrides,
    },
    null,
    2,
  );
}

describe("extended Lens style audit & independent gate runner", () => {
  it("detects fixed-size px typography while permitting rem, var fallbacks, and phone max() minimums", async () => {
    const { hasFixedSizeTypography } = await loadStyleAudit();
    expect(hasFixedSizeTypography("  font-size: 12px;", ".css")).toBe(true);
    expect(hasFixedSizeTypography("  font: 600 13px/1.2 sans-serif;", ".css")).toBe(true);
    expect(hasFixedSizeTypography('<span className="text-[11px]">hi</span>', ".tsx")).toBe(true);
    expect(hasFixedSizeTypography("const s = { fontSize: 12 };", ".tsx")).toBe(true);
    expect(hasFixedSizeTypography('const s = { fontSize: "14px" };', ".tsx")).toBe(true);
    expect(hasFixedSizeTypography("  font-size: max(16px, 12px);", ".css")).toBe(true);

    // Allowed scaling forms
    expect(hasFixedSizeTypography("  font-size: 0.875rem;", ".css")).toBe(false);
    expect(hasFixedSizeTypography("  font-size: var(--lens-text-sm, 12px);", ".css")).toBe(false);
    expect(
      hasFixedSizeTypography("  font: 600 var(--lens-text-sm, 12px) / 1 var(--lens-font-ui);", ".css"),
    ).toBe(false);
    expect(hasFixedSizeTypography("  font-size: max(16px, 0.9375rem);", ".css")).toBe(false);
    expect(hasFixedSizeTypography("  font-size: max(16px, var(--lens-text-base, 14px));", ".css")).toBe(false);
    expect(hasFixedSizeTypography("  /* font-size: 12px; */", ".css")).toBe(false);
    expect(hasFixedSizeTypography("  // fontSize: 12", ".tsx")).toBe(false);
  });

  it("audits every plugin UI, flags missing auditRoots, catches missing token sources, and separates test findings", async () => {
    const { isTestFile, runStyleAudit } = await loadStyleAudit();
    const repo = makeTempRepo({
      "src/ui/design/foundations/tokens.css":
        ":root {\n  --lens-text-primary: #ffffff;\n  --lens-text-sm: 0.8125rem;\n}\n",
      "src/ui/design/tokens/designTokenRegistry.json": baseRegistry({
        tokens: [
          {
            name: "--lens-text-primary",
            kind: "color",
            source: "foundation",
            foundationFiles: ["src/ui/design/foundations/tokens.css"],
            appearanceKeys: [],
            runtimeWriter: false,
            aliases: [],
            consumerScope: "app-wide",
          },
          {
            name: "--lens-text-sm",
            kind: "size",
            source: "foundation",
            foundationFiles: ["src/ui/design/foundations/tokens.css"],
            appearanceKeys: [],
            runtimeWriter: false,
            aliases: [],
            consumerScope: "app-wide",
          },
          {
            name: "--lens-ghost-token",
            kind: "color",
            source: "foundation",
            foundationFiles: [],
            appearanceKeys: [],
            runtimeWriter: false,
            aliases: [],
            consumerScope: "app-wide",
          },
          {
            name: "--lens-test-only-source",
            kind: "size",
            source: "foundation",
            foundationFiles: ["src/example.test.tsx"],
            appearanceKeys: [],
            runtimeWriter: false,
            aliases: [],
            consumerScope: "app-wide",
          },
        ],
      }),
      "src/example.test.tsx":
        'export const fixture = { color: "#ff0000", fontSize: 12 }; // test fixture\n',
      "plugins/lens.demo/ui/demo.css": [
        ".demo-action--primary:hover { color: var(--lens-text-primary); }",
        ".demo-bad { color: #123456; font-size: 11px; border-color: var(--lens-ghost-token); }",
        ".demo-unreg { color: var(--lens-not-registered); }",
      ].join("\n"),
      "plugins/lens.unlisted/ui/unlisted.css": ".unlisted { font-size: 10px; }\n",
    });

    try {
      const result = runStyleAudit(repo);
      expect(result.ok).toBe(false);

      // Test findings are strictly separated from production findings.
      expect(isTestFile("src/example.test.tsx")).toBe(true);
      expect(result.testFindings.length).toBeGreaterThan(0);
      expect(result.testFindings.every((f) => f.file === "src/example.test.tsx")).toBe(true);
      expect(result.productionFindings.some((f) => f.file === "src/example.test.tsx")).toBe(false);

      const prodMsgs = result.productionFindings.map((f) => f.message);
      // Plugin UI coverage check catches unlisted plugins/lens.unlisted/ui AND still audits it.
      expect(prodMsgs.some((m) => m.includes("missing plugin UI audit root: plugins/lens.unlisted/ui"))).toBe(true);
      expect(prodMsgs.some((m) => m.includes("plugins/lens.unlisted/ui/unlisted.css:1 fixed-size typography"))).toBe(true);
      // Plugin UI audit catches literal color, fixed-size px type, unregistered token, and undefined token read.
      expect(prodMsgs.some((m) => m.includes("plugins/lens.demo/ui/demo.css:2 literal color"))).toBe(true);
      expect(prodMsgs.some((m) => m.includes("plugins/lens.demo/ui/demo.css:2 fixed-size typography"))).toBe(true);
      expect(prodMsgs.some((m) => m.includes("plugins/lens.demo/ui/demo.css unregistered design token: --lens-not-registered"))).toBe(true);
      expect(prodMsgs.some((m) => m.includes("plugins/lens.demo/ui/demo.css:2 undefined token read: --lens-ghost-token"))).toBe(true);
      // Missing token source & test-only source claims caught in registry.
      expect(prodMsgs.some((m) => m.includes("missing token source: --lens-ghost-token"))).toBe(true);
      expect(prodMsgs.some((m) => m.includes("--lens-test-only-source claims test file as source"))).toBe(true);
      // BEM modifier `.demo-action--primary:hover` must NOT false-trigger legacy semantic alias `--primary:`.
      expect(prodMsgs.some((m) => m.includes("legacy semantic alias"))).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("passes cleanly when all production files obey tokens and only test fixtures have literals", async () => {
    const { runStyleAudit } = await loadStyleAudit();
    const repo = makeTempRepo({
      "src/ui/design/foundations/tokens.css":
        ":root {\n  --lens-text-primary: #ffffff;\n  --lens-text-sm: 0.8125rem;\n}\n",
      "src/ui/design/tokens/designTokenRegistry.json": baseRegistry(),
      "plugins/lens.demo/ui/demo.css":
        ".demo { color: var(--lens-text-primary); font-size: var(--lens-text-sm, 12px); }\n",
      "plugins/lens.demo/ui/demo.test.tsx":
        'export const c = "#abcdef";\n',
    });

    try {
      const result = runStyleAudit(repo);
      expect(result.ok).toBe(true);
      expect(result.productionFindings).toEqual([]);
      expect(result.testFindings.length).toBe(1);
      expect(result.testFindings[0].file).toBe("plugins/lens.demo/ui/demo.test.tsx");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("runs every gate independently even when an earlier gate exits non-zero", async () => {
    const { runGates } = await loadGateRunner();
    const { ok, results } = runGates(
      [
        { id: "first-fails", command: process.execPath, args: ["-e", "process.exit(1)"] },
        { id: "second-passes", command: process.execPath, args: ["-e", "process.exit(0)"] },
        { id: "third-fails", command: process.execPath, args: ["-e", "process.exit(2)"] },
      ],
      { stdio: "pipe" },
    );
    expect(ok).toBe(false);
    expect(results).toEqual([
      { id: "first-fails", ok: false, exitCode: 1, error: null },
      { id: "second-passes", ok: true, exitCode: 0, error: null },
      { id: "third-fails", ok: false, exitCode: 2, error: null },
    ]);
  });

  it("audits the real repo across src and every plugin UI root with separated reporting", async () => {
    const { runStyleAudit } = await loadStyleAudit();
    const result = runStyleAudit(repoRoot);
    expect(result.auditedRoots).toEqual(
      expect.arrayContaining([
        "src",
        "plugins/lens.activity/ui",
        "plugins/lens.ext.build-queue/ui",
        "plugins/lens.nexus/ui",
        "plugins/lens.slides/ui",
        "plugins/lens.video/ui",
      ]),
    );
    // Zero missing plugin UI roots.
    expect(
      result.productionFindings.filter((f) => f.category === "plugin-audit-coverage"),
    ).toEqual([]);
    // Production and test findings are strictly disjoint.
    expect(result.productionFindings.every((f) => f.scope === "production")).toBe(true);
    expect(result.testFindings.every((f) => f.scope === "test")).toBe(true);
    expect(result.testFindings.length).toBeGreaterThan(0);
  });
});
