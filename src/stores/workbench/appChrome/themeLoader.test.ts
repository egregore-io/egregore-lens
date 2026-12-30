// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { writeThemingSelection } from "@/lib/themingStore";
import { reapplyPersistedTheme } from "./themeLoader";

vi.mock("@/runtime", () => ({ useLensRuntime: vi.fn() }));

const root = document.documentElement;
const select = (themeId: string | null, snippets: string[] = []) =>
  writeThemingSelection({ themeId, snippets });
const reader = {
  readThemeCss: async (id: string) => `/* ${id} */`,
  readSnippetCss: async (id: string) => `/* ${id} */`,
  list: async () => ({ themes: [], snippets: [], root: "" }),
  readThemeView: async () => null,
};

afterEach(async () => {
  select(null);
  await reapplyPersistedTheme(reader);
  localStorage.clear();
});

it("restores the selected theme scope with its styles and clears both on reset", async () => {
  select("obsidian-deco", ["own"]);
  await reapplyPersistedTheme(reader);
  expect(root.dataset.lensTheme).toBe("obsidian-deco");
  expect(document.querySelector("#lens-theme-css")?.textContent).toContain("@layer lens-theme");
  expect(document.querySelector("#lens-user-css")?.textContent).toContain("own");
  select(null);
  await reapplyPersistedTheme(reader);
  expect(root.dataset.lensTheme).toBeUndefined();
  expect(document.querySelector("#lens-theme-css, #lens-user-css")).toBeNull();
});

it("ignores an obsolete theme read after switching to Prism", async () => {
  select("obsidian-deco");
  let finish!: (value: string) => void;
  const slow = reapplyPersistedTheme({
    ...reader, readThemeCss: () => new Promise(resolve => { finish = resolve; }),
  });
  select("obsidian-prism");
  await reapplyPersistedTheme(reader);
  finish("/* late */");
  await slow;
  expect(root.dataset.lensTheme).toBe("obsidian-prism");
  expect(document.querySelector("#lens-theme-css")?.textContent).toContain("obsidian-prism");
});

it("wears Obsidian Deco until somebody chooses, and keeps Obsidian Void once it was chosen", async () => {
  localStorage.clear();
  await reapplyPersistedTheme(reader);
  expect(root.dataset.lensTheme).toBe("obsidian-deco");
  select(null);
  await reapplyPersistedTheme(reader);
  expect(root.dataset.lensTheme).toBeUndefined();
});
