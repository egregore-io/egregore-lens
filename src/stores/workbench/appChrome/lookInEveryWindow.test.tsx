// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import { writeThemingAppearance, writeThemingSelection } from "@/lib/themingStore";
import { SettingsProvider } from "./settingsStore";
import { useThemeLoader } from "./themeLoader";

const readThemeLook = vi.hoisted(() => vi.fn(async (id: string | null) => ({ themes: id ? [{ id, said: null, css: `/* ${id} */` }] : [], palette: null })));
const runtime = vi.hoisted(() => ({ themes: { readThemeLook, readSnippetCss: async () => "" } }));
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
  await elsewhere(() => writeThemingSelection({ themeId: "obsidian-starlight", palette: null, snippets: [] }));
  expect([root.dataset.surface, root.dataset.lensTheme]).toEqual(["matte", "obsidian-starlight"]);
  const asked = readThemeLook.mock.calls.length;
  await elsewhere(() => writeThemingAppearance({ ...DEFAULT_APPEARANCE, surface: "glass" }));
  expect(root.dataset.surface).toBe("glass");
  expect(readThemeLook).toHaveBeenCalledTimes(asked);
});

function Choices() {
  const { activePalette, selectPalette } = useThemeLoader();
  return <button type="button" onClick={() => selectPalette("sea")}>{activePalette ?? "Default"}</button>;
}

it("goes back with another window to what it wore at the start, and shows it in the open choices", async () => {
  render(<SettingsProvider><Choices /></SettingsProvider>);
  await act(async () => {});
  await act(async () => screen.getByRole("button").click());
  expect(screen.getByRole("button").textContent).toBe("sea");
  expect(readThemeLook).toHaveBeenLastCalledWith("obsidian-deco", "sea");
  await elsewhere(() => writeThemingSelection({ themeId: "obsidian-deco", palette: null, snippets: [] }));
  expect(readThemeLook).toHaveBeenLastCalledWith("obsidian-deco", null);
  expect(screen.getByRole("button").textContent).toBe("Default");
});
