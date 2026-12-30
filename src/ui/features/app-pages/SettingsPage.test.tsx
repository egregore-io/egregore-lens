// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import {
  buildChromeContract,
  buildRailContract,
  createUnavailableCapabilities,
} from "@/ui/workbench/contracts";
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
import { createDefaultLayout, createIdFactory } from "@/ui/workbench/protocol";
import {
  SettingsContentPane,
  SettingsPage,
  SettingsRailPane,
} from "./SettingsPage";
import {
  clearSettingsContributionsForTest,
  registerSettingsContribution,
} from "./settings/settingsContribution";

vi.mock("@/stores/extensions", () => ({
  getExtensionSurface: vi.fn(() => ({
    extension: {
      description: "Plugin extension",
      id: "lens.example",
      name: "Example plugin",
      status: "installed",
      Icon: () => null,
    },
    surface: {
      description: "Plugin settings",
      id: "settings-pane",
      label: "Plugin settings",
      preferredChrome: "main",
      preferredSlot: "main",
      Render: () => <div>Plugin settings content</div>,
    },
  })),
}));

const { settingsState, closeSettingsSpy, setSectionSpy } = vi.hoisted(() => ({
  settingsState: {
    section: "custom-experimental",
  },
  closeSettingsSpy: vi.fn(),
  setSectionSpy: vi.fn((section: string) => {
    settingsState.section = section;
  }),
}));

vi.mock("@/stores/workbench/appChrome", () => ({
  useSettings: () => ({
    appearance: DEFAULT_APPEARANCE,
    closeSettings: closeSettingsSpy,
    experimental: {
      contextExplorerEnabled: false,
      contextExplorerMaxChars: 24_000,
      contextExplorerShowMetadata: false,
      externalEditorCommand: "",
    },
    replaceAppearance: vi.fn(),
    section: settingsState.section,
    setSection: setSectionSpy,
    updateAppearance: vi.fn(),
    updateExperimental: vi.fn(),
  }),
  useThemeLoader: () => ({
    activeThemeId: null,
    enabledSnippets: [],
    error: "",
    openFolder: vi.fn(),
    reload: vi.fn(),
    root: "",
    selectTheme: vi.fn(),
    snippets: [],
    themes: [],
    palettes: [],
    fonts: [],
    toggleSnippet: vi.fn(),
  }),
}));

describe("SettingsPage contribution shell", () => {
  beforeEach(() => {
    clearSettingsContributionsForTest();
    closeSettingsSpy.mockClear();
    setSectionSpy.mockClear();
    settingsState.section = "custom-experimental";
    registerSettingsContribution({
      id: "core.custom-experimental",
      owner: "core",
      title: "Custom experimental",
      category: "core",
      route: { pageId: "custom-experimental" },
      rail: { label: "Custom experimental", icon: "FlaskConical", order: 5 },
      dataBoundary: { kind: "local" },
      render: { componentId: "experimental" },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("renders settings navigation from registered contributions", () => {
    render(<SettingsRailPane />);

    expect(
      screen.getByRole("button", { name: /custom experimental/i }),
    ).toBeTruthy();
  });

  it("keeps the Lens brand as the back action and uses named icons before native fallback glyphs", () => {
    registerSettingsContribution({
      id: "core.appearance",
      owner: "core",
      title: "Appearance",
      category: "core",
      route: { pageId: "appearance" },
      rail: { label: "Appearance", icon: "Palette", glyph: "▦", order: 10 },
      dataBoundary: { kind: "local" },
      render: { componentId: "appearance" },
    });
    render(<SettingsRailPane />);
    const item = screen.getByRole("button", { name: "Appearance" });
    expect(item.querySelector("svg")).toBeTruthy();
    expect(item.textContent).toBe("Appearance");
    fireEvent.click(screen.getByRole("button", { name: "Back to app" }));
    expect(closeSettingsSpy).toHaveBeenCalledOnce();
  });

  it("renders the selected settings content from its contribution render ref", () => {
    render(<SettingsContentPane />);

    expect(
      screen.getByRole("heading", { name: /experimental/i }),
    ).toBeTruthy();
  });

  it("renders plugin settings surfaces from registered contribution render refs", () => {
    clearSettingsContributionsForTest();
    settingsState.section = "plugin:lens.example:settings";
    registerSettingsContribution({
      id: "plugin:lens.example:settings",
      owner: "plugin:lens.example",
      title: "Plugin settings",
      category: "plugin",
      route: { pageId: "plugin:lens.example:settings" },
      rail: { label: "Plugin settings", order: 50 },
      dataBoundary: { kind: "plugin" },
      render: { surfaceId: "extension:lens.example:settings-pane" },
    });

    render(<SettingsContentPane />);

    expect(screen.getByText("Plugin settings content")).toBeTruthy();
  });

  it("renders the native Job roles settings section when registered", () => {
    clearSettingsContributionsForTest();
    settingsState.section = "project-job-roles";
    registerSettingsContribution({
      id: "core.project-job-roles",
      owner: "core",
      title: "Job roles",
      category: "core",
      route: { pageId: "project-job-roles" },
      rail: { label: "Job roles", icon: "job-roles", order: 32 },
      dataBoundary: { kind: "local" },
      render: { componentId: "project-job-roles" },
    });

    render(<SettingsRailPane />);
    expect(screen.getByTestId("settings-nav-project-job-roles")).toBeTruthy();

    render(<SettingsContentPane />);
    expect(screen.getByRole("heading", { level: 1, name: /^job roles$/i })).toBeTruthy();
    // No project picked: the project-scoped page asks for one.
    expect(screen.getByText(/Choose a project to see and edit its job roles/)).toBeTruthy();
  });

  it("renders the phone Settings bar whose drawer switches pages and goes Back to app", async () => {
    registerSettingsContribution({
      id: "core.project-job-roles",
      owner: "core",
      title: "Job roles",
      category: "core",
      route: { pageId: "project-job-roles" },
      rail: { label: "Job roles", icon: "job-roles", order: 32 },
      dataBoundary: { kind: "local" },
      render: { componentId: "project-job-roles" },
    });

    render(<SettingsContentPane />);

    const switcher = screen.getByTestId("settings-section-switcher");
    expect(switcher.getAttribute("aria-label")).toContain("Custom experimental");
    expect(screen.getByRole("button", { name: "Find a setting" })).toBeTruthy();

    fireEvent.click(switcher);
    fireEvent.click(await screen.findByTestId("settings-compact-back"));
    expect(closeSettingsSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(switcher);
    fireEvent.click(await screen.findByTestId("settings-drawer-project-job-roles"));
    expect(setSectionSpy).toHaveBeenCalledWith("project-job-roles");
  });

  it("keeps settings_nav rail items visible >= 900px in TiledLayout without triggering the narrow container query", () => {
    clearSettingsContributionsForTest();
    settingsState.section = "project-job-roles";
    registerSettingsContribution({
      id: "core.project-job-roles",
      owner: "core",
      title: "Job roles",
      category: "core",
      route: { pageId: "project-job-roles" },
      rail: { label: "Job roles", icon: "job-roles", order: 32 },
      dataBoundary: { kind: "local" },
      render: { componentId: "project-job-roles" },
    });

    const css = readFileSync(resolve(__dirname, "./app-pages.css"), "utf8");
    expect(css).toMatch(
      /\.lens-settings-page:has\(>\s*\.lens-settings-sidebar\):has\(>\s*\.lens-settings-main\)\s*\{[^}]*container-name:\s*settings-page;/,
    );
    expect(css).not.toMatch(
      /\.lens-settings-page:has\(>\s*\.lens-settings-sidebar\)\s*\{[^}]*container-name:\s*settings-page;/,
    );
    expect(css).toMatch(
      /@container settings-page \(max-width: 899px\)\s*\{[^@]*\.lens-settings-page\s*>\s*\.lens-settings-sidebar\s*\{\s*display:\s*none;/,
    );

    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      "matchMedia",
      vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );

    try {
      const ids = createIdFactory();
      const base = createDefaultLayout(ids);
      const withSettingsLeft = {
        ...base,
        regions: {
          ...base.regions,
          left: { ...base.regions.left, mode: "open" as const },
        },
      };
      const chrome = buildChromeContract({ layout: withSettingsLeft });
      const settingsRailContract = buildRailContract({
        id: "left",
        label: "Settings",
        header: chrome.header,
        controls: "none",
        capabilities: createUnavailableCapabilities(),
        composition: {
          kind: "single",
          pane: {
            surfaceId: "settings_nav",
            contributionId: "settings_nav",
            kind: "settings",
            title: "Settings",
          },
          paneChrome: "none",
          backdrop: "full-rail",
        },
      });

      function Harness() {
        const layout = useLayoutPort();
        return (
          <TiledLayout
            port={layout}
            railContract={settingsRailContract}
            renderRailPane={() => <SettingsRailPane />}
            renderSurface={() => <SettingsContentPane />}
          />
        );
      }

      const tiled = render(
        <LensRuntimeProvider runtime={createTestRuntime()}>
          <WorkbenchEngineProvider>
            <LayoutStoreProvider ephemeral initialLayout={withSettingsLeft}>
              <Harness />
            </LayoutStoreProvider>
          </WorkbenchEngineProvider>
        </LensRuntimeProvider>,
      );

      const rail = tiled.container.querySelector(".lens-tiled-rail");
      expect(rail).not.toBeNull();
      const railNavJobRoles = rail?.querySelector('[data-testid="settings-nav-project-job-roles"]');
      expect(railNavJobRoles).not.toBeNull();

      const railSettingsPage = rail?.querySelector(".lens-settings-page");
      expect(railSettingsPage?.querySelector(":scope > .lens-settings-sidebar")).not.toBeNull();
      expect(railSettingsPage?.querySelector(":scope > .lens-settings-main")).toBeNull();
      expect(
        railSettingsPage?.matches(
          ".lens-settings-page:has(> .lens-settings-sidebar):has(> .lens-settings-main)",
        ),
      ).toBe(false);

      const mainSettingsPage = tiled.container.querySelector(".lens-tiled-main .lens-settings-page");
      expect(mainSettingsPage?.querySelector(":scope > .lens-settings-sidebar")).toBeNull();
      expect(mainSettingsPage?.querySelector(":scope > .lens-settings-main")).not.toBeNull();
      tiled.unmount();

      const standalone = render(<SettingsPage />);
      const standalonePage = standalone.container.querySelector(".lens-settings-page");
      expect(standalonePage?.querySelector(":scope > .lens-settings-sidebar")).not.toBeNull();
      expect(standalonePage?.querySelector(":scope > .lens-settings-main")).not.toBeNull();
      expect(
        standalonePage?.matches(
          ".lens-settings-page:has(> .lens-settings-sidebar):has(> .lens-settings-main)",
        ),
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
