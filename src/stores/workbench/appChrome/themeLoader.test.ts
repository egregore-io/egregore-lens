// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { writeThemingSelection } from "@/lib/themingStore";
import { reapplyPersistedTheme } from "./themeLoader";

vi.mock("@/runtime", () => ({ useLensRuntime: vi.fn() }));

const root = document.documentElement;
const select = (themeId: string | null, snippets: string[] = []) =>
  writeThemingSelection({ themeId, palette: null, snippets });
const reader = {
  readThemeLook: async (id: string | null) => ({ themes: id ? [{ id, said: null, css: `/* ${id} */` }] : [], palette: null }),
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

it("ignores an obsolete theme read after switching to Starlight", async () => {
  select("obsidian-deco");
  let finish!: (value: Awaited<ReturnType<typeof reader.readThemeLook>>) => void;
  const slow = reapplyPersistedTheme({
    ...reader, readThemeLook: () => new Promise(resolve => { finish = resolve; }),
  });
  select("obsidian-starlight");
  await reapplyPersistedTheme(reader);
  finish({ themes: [{ id: "obsidian-deco", said: null, css: "/* late */" }], palette: null });
  await slow;
  expect(root.dataset.lensTheme).toBe("obsidian-starlight");
  expect(document.querySelector("#lens-theme-css")?.textContent).toContain("obsidian-starlight");
});

it("wears Obsidian Deco until somebody chooses, and keeps Obsidian Void once it was chosen", async () => {
  localStorage.clear();
  await reapplyPersistedTheme(reader);
  expect(root.dataset.lensTheme).toBe("obsidian-deco");
  select(null);
  await reapplyPersistedTheme(reader);
  expect(root.dataset.lensTheme).toBeUndefined();
});
