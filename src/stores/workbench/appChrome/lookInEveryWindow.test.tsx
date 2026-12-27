// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import { writeThemingAppearance, writeThemingSelection } from "@/lib/themingStore";
import { SettingsProvider } from "./settingsStore";

const readThemeCss = vi.hoisted(() => vi.fn(async (id: string) => `/* ${id} */`));
const runtime = vi.hoisted(() => ({ themes: { readThemeCss, readSnippetCss: async () => "" } }));
vi.mock("@/runtime", () => ({ useLensRuntime: () => runtime }));

const root = document.documentElement;
/** What a window hears when another one has stored something. */
const elsewhere = async (store: () => void) => act(async () => {
  store();
  window.dispatchEvent(new StorageEvent("storage", { key: "lens.theming.v1" }));
});
beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("wears the finish and the theme that were chosen in another window", async () => {
  render(<SettingsProvider><i /></SettingsProvider>);
  await act(async () => {});
  expect([root.dataset.surface, root.dataset.lensTheme]).toEqual(["glass", "obsidian-deco"]);
  await elsewhere(() => writeThemingAppearance({ ...DEFAULT_APPEARANCE, surface: "matte" }));
  expect([root.dataset.surface, root.dataset.lensTheme]).toEqual(["matte", "obsidian-deco"]);
  await elsewhere(() => writeThemingSelection({ themeId: "obsidian-starlight", snippets: [] }));
  expect([root.dataset.surface, root.dataset.lensTheme]).toEqual(["matte", "obsidian-starlight"]);
  const asked = readThemeCss.mock.calls.length;
  await elsewhere(() => writeThemingAppearance({ ...DEFAULT_APPEARANCE, surface: "glass" }));
  expect(root.dataset.surface).toBe("glass");
  expect(readThemeCss).toHaveBeenCalledTimes(asked);
});
