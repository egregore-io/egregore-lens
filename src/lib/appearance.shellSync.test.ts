// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyAppearanceSettings,
  DEFAULT_APPEARANCE,
  LIGHT_APPEARANCE,
} from "./appearance";

describe("shell appearance synchronization on applyAppearanceSettings", () => {
  const origElectron = window.lensElectron;
  const origAndroid = window.lensAppearance;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    document.head.querySelectorAll('meta[name="theme-color"]').forEach((el) => el.remove());
    const lightFallback = document.createElement("meta");
    lightFallback.setAttribute("name", "theme-color");
    lightFallback.setAttribute("data-lens-system-fallback", "");
    lightFallback.setAttribute("media", "(prefers-color-scheme: light)");
    lightFallback.setAttribute("content", LIGHT_APPEARANCE.background);
    document.head.appendChild(lightFallback);
  });

  afterEach(() => {
    window.lensElectron = origElectron;
    window.lensAppearance = origAndroid;
    window.matchMedia = origMatchMedia;
    document.head.querySelectorAll('meta[name="theme-color"]').forEach((el) => el.remove());
  });

  it("synchronizes runtime theme-color, Electron window background, and Android bridge for light & dark", () => {
    const setWindowAppearance = vi.fn(async () => undefined);
    const postMessage = vi.fn();
    window.lensElectron = { setWindowAppearance } as unknown as NonNullable<Window["lensElectron"]>;
    window.lensAppearance = { postMessage };

    applyAppearanceSettings({ ...DEFAULT_APPEARANCE, themeMode: "light" });

    expect(document.head.querySelectorAll('meta[name="theme-color"][data-lens-system-fallback]')).toHaveLength(0);
    expect(
      document.head.querySelector('meta[name="theme-color"][data-lens-runtime="true"]')?.getAttribute("content"),
    ).toBe(LIGHT_APPEARANCE.background);
    expect(setWindowAppearance).toHaveBeenLastCalledWith({
      theme: "light",
      backgroundColor: LIGHT_APPEARANCE.background,
    });
    expect(postMessage).toHaveBeenLastCalledWith(
      JSON.stringify({ theme: "light", background: LIGHT_APPEARANCE.background }),
    );

    applyAppearanceSettings({ ...DEFAULT_APPEARANCE, themeMode: "dark" });

    expect(
      document.head.querySelector('meta[name="theme-color"][data-lens-runtime="true"]')?.getAttribute("content"),
    ).toBe(DEFAULT_APPEARANCE.background);
    expect(setWindowAppearance).toHaveBeenLastCalledWith({
      theme: "dark",
      backgroundColor: DEFAULT_APPEARANCE.background,
    });
    expect(postMessage).toHaveBeenLastCalledWith(
      JSON.stringify({ theme: "dark", background: DEFAULT_APPEARANCE.background }),
    );
  });

  it("follows system prefers-color-scheme: light when themeMode is system", () => {
    window.matchMedia = vi.fn(() => ({ matches: true }) as unknown as MediaQueryList);
    const setWindowAppearance = vi.fn(async () => undefined);
    window.lensElectron = { setWindowAppearance } as unknown as NonNullable<Window["lensElectron"]>;

    applyAppearanceSettings({ ...DEFAULT_APPEARANCE, themeMode: "system" });

    expect(document.documentElement.dataset.theme).toBe("light");
    expect(
      document.head.querySelector('meta[name="theme-color"][data-lens-runtime="true"]')?.getAttribute("content"),
    ).toBe(LIGHT_APPEARANCE.background);
    expect(setWindowAppearance).toHaveBeenCalledWith({
      theme: "light",
      backgroundColor: LIGHT_APPEARANCE.background,
    });
  });
});
