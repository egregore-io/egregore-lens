// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { loadThemeViews } from "@/ui/theme-views/themeViews";
import { wearShipped } from "@/ui/theme-views/wearForTests";
import { inksFor } from "./LookFigure";
import type { Look } from "./look";
import { PreviewLens, type Scene } from "./PreviewLens";

const look = { appearance: DEFAULT_APPEARANCE, inks: inksFor("dark"), name: "Harbour" } as unknown as Look;
const preview = (scene: Scene) => <PreviewLens look={look} scene={scene} />;
const has = (css: string) => document.querySelector(css) !== null;
installLensRuntime(createTestRuntime({} as never));
afterEach(async () => { cleanup(); await wearShipped(null); });

it("draws the window, what stands beside a chat and the projects with the views of the theme", async () => {
  await wearShipped("obsidian-starlight");
  const { rerender } = render(preview("chat"));
  await waitFor(() => expect(has(".sl-beside")).toBe(true), { timeout: 15_000 });
  expect(has(".lens-app-shell > .sl-window")).toBe(true);
  expect(has(".lens-look-mini")).toBe(false);
  rerender(preview("projects"));
  await waitFor(() => expect(has(".sl-projects")).toBe(true));
  expect(screen.getByText("One thing needs you")).toBeTruthy();
}, 20_000);

it("shows how Lens itself arranges things in a theme without views", async () => {
  await wearShipped("obsidian-deco");
  const { rerender } = render(preview("chat"));
  expect([...document.querySelectorAll(".lens-look-mini > [data-part]")].map((part) => (part as HTMLElement).dataset.part)).toEqual(["rail", "chat", "side"]);
  rerender(preview("projects"));
  await waitFor(() => expect(has(".projects-today")).toBe(true), { timeout: 15_000 });
}, 20_000);

it("draws no view of a theme from the folder that has not been allowed", async () => {
  const readThemeView = vi.fn();
  await act(() => loadThemeViews({ list: async () => ({ themes: [{ id: "harbour", name: "Harbour", allowed: false, views: { "chat.beside": "beside.tsx", window: "window.tsx" } }], snippets: [], root: "" }), readThemeView } as never, "harbour"));
  render(preview("chat"));
  expect(has(".lens-look-mini")).toBe(true);
  expect(readThemeView).not.toHaveBeenCalled();
});

it("is one picture with one name, and nothing in it can be reached", () => {
  render(preview("chat"));
  const picture = screen.getByRole("img", { name: "Harbour: Chat" });
  expect(picture.firstElementChild!.hasAttribute("inert")).toBe(true);
  expect(screen.queryAllByRole("button")).toEqual([]);
});
