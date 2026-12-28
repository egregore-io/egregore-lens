// @vitest-environment node
// One-way dependency invariant — standalone plugins like lens.video may
// consume Projects' public context API, but Projects and the plugin integration
// schema must never depend on, list, or reference Video.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OFFICIAL_PROJECT_INTEGRATION_IDS } from "./projectDependencyState";
import { validateRawPluginManifest } from "@/plugin/schema/generated";

const REPO_ROOT = path.resolve(__dirname, "../../../..");

const PROJECTS_SOURCE_PATHS = [
  "src/ui/extensions/projects-dashboard",
  "src/ui/features/projects",
  "src/ports/extensions/ProjectIntegrationPort.ts",
  "src/plugin/schema",
  "src-tauri/src-python/lens/domains/projects",
  "src-tauri/src-python/lens/plugin",
];

const FORBIDDEN_VIDEO_PLUGIN_REF =
  /(?:\blens[._-]video\b|\bproject[_-]?video\b|\bvideo[_-]?(?:plugin|editor|studio|pane|surface|tab)\b|\bplugins\/[^'"\s]*video\b|(?:^|\s)(?:import|from)\s+[^\n]*\bvideo\b)/i;

function isTestFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  return (
    normalized.includes("/__tests__/") ||
    normalized.includes("/tests/") ||
    /\.test\.[cm]?[jt]sx?$/.test(normalized) ||
    /\.spec\.[cm]?[jt]sx?$/.test(normalized) ||
    /(?:^|\/)test_[^/]+\.py$/.test(normalized)
  );
}

function collectSourceFiles(targetPath: string, out: string[] = []): string[] {
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    const rel = path.relative(REPO_ROOT, targetPath);
    if (!isTestFile(rel)) out.push(targetPath);
    return out;
  }
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "__pycache__") continue;
    const child = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      const relDir = path.relative(REPO_ROOT, child).replace(/\\/g, "/");
      if (relDir.endsWith("/__tests__") || relDir.endsWith("/tests")) continue;
      collectSourceFiles(child, out);
    } else if (entry.isFile()) {
      const rel = path.relative(REPO_ROOT, child);
      if (!isTestFile(rel)) out.push(child);
    }
  }
  return out;
}

describe("Projects never depends on or references standalone Video plugin", () => {
  it("contains zero references to the lens.video plugin or its imports across Projects and plugin schema source", () => {
    const violations: string[] = [];
    for (const relTarget of PROJECTS_SOURCE_PATHS) {
      const fullTarget = path.join(REPO_ROOT, relTarget);
      for (const file of collectSourceFiles(fullTarget)) {
        const text = fs.readFileSync(file, "utf8");
        const lines = text.split(/\r?\n/);
        lines.forEach((line, index) => {
          if (FORBIDDEN_VIDEO_PLUGIN_REF.test(line)) {
            violations.push(
              `${path.relative(REPO_ROOT, file)}:${index + 1}: ${line.trim()}`,
            );
          }
        });
      }
    }
    expect(violations).toEqual([]);
  });

  it("OFFICIAL_PROJECT_INTEGRATION_IDS only includes action-board and nexus", () => {
    expect([...OFFICIAL_PROJECT_INTEGRATION_IDS]).toEqual(["action-board", "nexus"]);
  });

  it("lens.video manifest stays a valid standalone Lens plugin with no projectIntegrations or projectTab", () => {
    const manifestPath = path.join(REPO_ROOT, "plugins/lens.video/lens-plugin.json");
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      id: string;
      contributes: {
        surfaces?: Array<{ id: string }>;
        panePicker?: Array<{ id: string }>;
        projectIntegrations?: unknown;
      };
    };
    expect(raw.id).toBe("lens.video");
    expect(raw.contributes.projectIntegrations).toBeUndefined();
    expect(raw.contributes.surfaces?.map((s) => s.id)).toContain("video");
    expect(raw.contributes.panePicker?.map((p) => p.id)).toContain("video");
    const validation = validateRawPluginManifest("lens.video", raw);
    expect(validation).toEqual({
      error: null,
      manifest: expect.objectContaining({ id: "lens.video" }),
    });

    const rejected = validateRawPluginManifest("lens.video", {
      ...raw,
      contributes: {
        ...raw.contributes,
        projectIntegrations: [
          {
            id: "video",
            contract: "lens.project-video",
            version: 1,
            title: "Video",
            goToLabel: "Open",
          },
        ],
      },
    });
    expect(rejected.error).not.toBeNull();
  });
});
