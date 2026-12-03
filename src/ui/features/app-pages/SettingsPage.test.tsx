// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import { SettingsContentPane, SettingsRailPane } from "./SettingsPage";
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
    render(<SettingsRailPane />);

    expect(
      screen.getByRole("button", { name: /custom experimental/i }),
    ).toBeTruthy();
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
    settingsState.section = "job-roles";
    registerSettingsContribution({
      id: "core.job-roles",
      owner: "core",
      title: "Job roles",
      category: "core",
      route: { pageId: "job-roles" },
      rail: { label: "Job roles", icon: "job-roles", order: 32 },
      dataBoundary: { kind: "local" },
      render: { componentId: "job-roles" },
    });

    render(<SettingsRailPane />);
    expect(screen.getByTestId("settings-nav-job-roles")).toBeTruthy();

    render(<SettingsContentPane />);
    expect(screen.getByRole("heading", { level: 1, name: /^job roles$/i })).toBeTruthy();
    expect(screen.getByLabelText("New job role name")).toBeTruthy();
  });

  it("renders the compact section switcher menu and Back to app action in SettingsContentPane", async () => {
    registerSettingsContribution({
      id: "core.job-roles",
      owner: "core",
      title: "Job roles",
      category: "core",
      route: { pageId: "job-roles" },
      rail: { label: "Job roles", icon: "job-roles", order: 32 },
      dataBoundary: { kind: "local" },
      render: { componentId: "job-roles" },
    });

    render(<SettingsContentPane />);

    const switcher = screen.getByTestId("settings-section-switcher");
    expect(switcher.textContent).toContain("Custom experimental");

    fireEvent.click(screen.getByTestId("settings-compact-back"));
    expect(closeSettingsSpy).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(switcher, { pointerType: "mouse", button: 0 });
    const jobRolesItem = await screen.findByTestId("settings-switcher-item-job-roles");
    fireEvent.click(jobRolesItem);
    expect(setSectionSpy).toHaveBeenCalledWith("job-roles");
  });
});
