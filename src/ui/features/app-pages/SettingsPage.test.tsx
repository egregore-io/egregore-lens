// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import { SettingsPage } from "./SettingsPage";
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
    render(<SettingsPage />);

    // In the list, and in the bar of a narrow window.
    expect(
      screen.getAllByRole("button", { name: /custom experimental/i }).length,
    ).toBeGreaterThan(0);
  });

  it("goes back to Lens from the list and uses named icons before native fallback glyphs", () => {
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
    render(<SettingsPage />);
    const item = screen.getByRole("button", { name: "Appearance" });
    expect(item.querySelector("svg")).toBeTruthy();
    expect(item.textContent).toBe("Appearance");
    fireEvent.click(screen.getByRole("button", { name: "Back to Lens" }));
    expect(closeSettingsSpy).toHaveBeenCalledOnce();
  });

  it("renders the selected settings content from its contribution render ref", () => {
    render(<SettingsPage />);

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

    render(<SettingsPage />);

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

    render(<SettingsPage />);
    expect(screen.getByTestId("settings-nav-project-job-roles")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: /^job roles$/i })).toBeTruthy();
    // No project picked: the project-scoped page asks for one.
    expect(screen.getByText(/Choose a project to see and edit its job roles/)).toBeTruthy();
  });

  it("opens its list from the bar of a narrow window, and goes back to Lens from there", async () => {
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

    render(<SettingsPage />);

    const switcher = screen.getByTestId("settings-section-switcher");
    expect(switcher.getAttribute("aria-label")).toContain("Custom experimental");

    fireEvent.click(switcher);
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Back to Lens" }));
    expect(closeSettingsSpy).toHaveBeenCalledTimes(1);

    fireEvent.click(within(screen.getByRole("dialog")).getByTestId("settings-nav-project-job-roles"));
    expect(setSectionSpy).toHaveBeenCalledWith("project-job-roles");
  });
});
