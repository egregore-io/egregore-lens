import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "../../..");

function* walkFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      yield* walkFiles(full);
    } else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(entry)) {
      yield full;
    }
  }
}

const FORBIDDEN_EDITOR_IMPORTS = [
  /from\s+["']@codemirror\//,
  /from\s+["']@lezer\//,
  /from\s+["']@replit\/codemirror-vim/,
  /import\s*\(\s*["']@codemirror\//,
  /import\s*\(\s*["']@lezer\//,
  /import\s*\(\s*["']@replit\/codemirror-vim/,
];

describe("C42 editor-plane import and serializer boundaries", () => {
  it("forbids CodeMirror, Lezer, and codemirror-vim imports in @lens/plugin and core/types.ts", () => {
    const publicFiles = [
      join(ROOT, "src/plugin/index.ts"),
      join(ROOT, "src/plugin/editor-plane.ts"),
      join(ROOT, "src/plugin/context.ts"),
      join(ROOT, "src/ui/features/editor/core/types.ts"),
    ];
    for (const file of publicFiles) {
      const source = readFileSync(file, "utf8");
      for (const pattern of FORBIDDEN_EDITOR_IMPORTS) {
        expect(source, `${relative(ROOT, file)} must not match ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it("forbids CodeMirror, Lezer, and codemirror-vim imports in plugins/*/ui/**", () => {
    const pluginsDir = join(ROOT, "plugins");
    for (const pluginName of readdirSync(pluginsDir)) {
      const uiDir = join(pluginsDir, pluginName, "ui");
      try {
        if (!statSync(uiDir).isDirectory()) continue;
      } catch {
        continue;
      }
      for (const file of walkFiles(uiDir)) {
        const source = readFileSync(file, "utf8");
        for (const pattern of FORBIDDEN_EDITOR_IMPORTS) {
          expect(source, `${relative(ROOT, file)} must not import CodeMirror/Lezer`).not.toMatch(
            pattern,
          );
        }
      }
    }
  });

  it("confines sliceDoc, sliceString, and doc.toString() on content to core/serialize.ts", () => {
    const coreDir = join(ROOT, "src/ui/features/editor/core");
    const forbiddenContentReads = [/\.sliceDoc\s*\(/, /\.sliceString\s*\(/, /\.doc\.toString\s*\(/];
    for (const file of walkFiles(coreDir)) {
      const rel = relative(ROOT, file);
      if (rel.endsWith("serialize.ts") || /\.test\.tsx?$/.test(rel)) continue;
      const source = readFileSync(file, "utf8");
      for (const pattern of forbiddenContentReads) {
        expect(source, `${rel} must use core/serialize.ts instead of ${pattern}`).not.toMatch(
          pattern,
        );
      }
    }
  });
});
