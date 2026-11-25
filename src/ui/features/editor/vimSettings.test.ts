import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXPERIMENTAL_SETTINGS,
  normalizeExperimentalSettings,
} from "@/stores/workbench/appChrome/experimentalSettings";
import { effectiveVim } from "./vimSettings";

describe("vim is a graduated, opt-in editor preference", () => {
  it("both preferences are off by default", () => {
    expect(DEFAULT_EXPERIMENTAL_SETTINGS.editorPreview).toBe(false);
    expect(DEFAULT_EXPERIMENTAL_SETTINGS.editorVim).toBe(false);
    expect(normalizeExperimentalSettings({}).editorPreview).toBe(false);
    expect(normalizeExperimentalSettings({ editorVim: "yes" }).editorVim).toBe(false);
  });

  it("vim is controlled solely by editorVim, independent of editorPreview and build flavor", () => {
    expect(effectiveVim({ ...DEFAULT_EXPERIMENTAL_SETTINGS, editorPreview: false, editorVim: true })).toBe(true);
    expect(effectiveVim({ ...DEFAULT_EXPERIMENTAL_SETTINGS, editorPreview: true, editorVim: true })).toBe(true);
    expect(effectiveVim({ ...DEFAULT_EXPERIMENTAL_SETTINGS, editorPreview: true, editorVim: false })).toBe(false);
    expect(effectiveVim({ ...DEFAULT_EXPERIMENTAL_SETTINGS, editorPreview: false, editorVim: false })).toBe(false);
  });

  it("persisted editorVim=true stays active in release builds without editorPreview", () => {
    const stored = normalizeExperimentalSettings({ editorPreview: false, editorVim: true });
    expect(stored.editorVim).toBe(true);
    expect(effectiveVim(stored)).toBe(true);
  });
});

describe("the vim import boundary", () => {
  it("src/ui/features/editor/vim.ts is the only production importer of @replit/codemirror-vim, and only dynamically", () => {
    const roots = ["src", "plugins"].map((dir) => path.join(process.cwd(), dir));
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) {
          if (name !== "node_modules") walk(full);
        } else if (/\.(ts|tsx|js|jsx|mjs)$/.test(name) && !/\.test\./.test(name)) {
          const text = readFileSync(full, "utf8");
          if (text.includes("@replit/codemirror-vim")) offenders.push(path.relative(process.cwd(), full));
        }
      }
    };
    roots.forEach(walk);
    expect(offenders).toEqual(["src/ui/features/editor/vim.ts"]);
    const source = readFileSync(path.join(process.cwd(), "src/ui/features/editor/vim.ts"), "utf8");
    expect(source).not.toMatch(/^\s*import\s[^(]*["']@replit\/codemirror-vim/m);
    // One runtime dynamic import; a type-only `typeof import(...)` is erased at compile time.
    expect(source.match(/(?<!typeof )import\(\s*["']@replit\/codemirror-vim["']\s*\)/g)).toHaveLength(1);
  });
});
