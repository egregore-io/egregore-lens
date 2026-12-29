// @vitest-environment jsdom
// A theme decides colours and pictures. Which version of a screen stands is the same in all of them.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useLookFamily } from "@/lib/lensTheme";
import { usePictureFamily } from "@/ui/extensions/projects-dashboard/projectDesign";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { useFramedComposer } from "@/ui/features/chat/composer/composerFrame";
import { useChatVersion, useChatVersionsOffered } from "@/ui/features/chat/versions/chatVersion";

const root = process.cwd();
const themes = readdirSync(join(root, "src-tauri/src-python/lens/domains/themes/bundled"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
/** Obsidian Void is the ground itself: it has no file, and the window then names no theme. */
const all = [undefined, ...themes];
const wear = (theme: string | undefined) => {
  if (theme) document.documentElement.dataset.lensTheme = theme;
  else delete document.documentElement.dataset.lensTheme;
};
afterEach(() => { cleanup(); wear(undefined); });

const layout = () => [useFramedComposer(), useChatVersionsOffered(), useChatVersion()];

it("finds the bundled themes", () => {
  expect(themes).toEqual(expect.arrayContaining(["obsidian-deco", "obsidian-starlight", "obsidian-prism", "obsidian-nocturne"]));
});

it.each(all)("gives the same layouts under the theme %s", (theme) => {
  wear(theme);
  expect(renderHook(layout).result.current).toEqual([true, true, "sleek"]);
});

it.each(all)("takes the pictures of the theme %s", (theme) => {
  wear(theme);
  expect(renderHook(useLookFamily).result.current).toBe(theme === "obsidian-starlight" ? "starlight" : "deco");
});

it.each(["deco", "starlight"] as const)("lets a project's own %s design change the pictures and nothing else", (design) => {
  for (const theme of all) {
    wear(theme);
    const inProject = renderHook(() => ({ pictures: usePictureFamily(), layout: layout() }), {
      wrapper: ({ children }) => <ThemeScope value={{ "data-pc-design": design }}>{children}</ThemeScope>,
    }).result.current;
    expect(inProject).toEqual({ pictures: design, layout: renderHook(layout).result.current });
    cleanup();
  }
});

describe("the stylesheets", () => {
  const sheets = ["src", "plugins"].flatMap((folder) => readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".css") && !path.includes("node_modules")).map((path) => join(folder, path)));

  it("never ask for a theme by its name", () => {
    const asking = sheets.filter((path) => /\[data-lens-theme\b(?!-)[^\]]*\]/.test(readFileSync(join(root, path), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")));
    expect(sheets.length).toBeGreaterThan(50);
    expect(asking).toEqual([]);
  });
});

describe("the code", () => {
  /** The default, the pictures of a theme, and the small preview of each theme in Settings. */
  const mayName = [
    "src/lib/lensTheme.ts", "src/lib/themingStore.ts", "src/settings/core/schema.ts",
    "src/ui/features/app-pages/settings/ThemeScreen.tsx",
  ];
  const files = ["src", "plugins"].flatMap((folder) => readdirSync(join(root, folder), { recursive: true, encoding: "utf8" })
    .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path) && !path.includes("node_modules")).map((path) => join(folder, path)));

  it("names a theme only where themes are chosen and drawn", () => {
    const name = new RegExp(`["'\`](${["obsidian-void", ...themes].join("|")})["'\`]`);
    const naming = files.filter((path) => name.test(readFileSync(join(root, path), "utf8")));
    expect(files.length).toBeGreaterThan(500);
    expect(naming.sort()).toEqual([...mayName].sort());
  });
});
