// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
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

const { settingsState } = vi.hoisted(() => ({
  settingsState: {
    section: "custom-experimental",
  },
}));

vi.mock("@/stores/workbench/appChrome", () => ({
  useSettings: () => ({
    appearance: DEFAULT_APPEARANCE,
    closeSettings: vi.fn(),
    experimental: {
      contextExplorerEnabled: false,
      contextExplorerMaxChars: 24_000,
      contextExplorerShowMetadata: false,
      externalEditorCommand: "",
    },
    replaceAppearance: vi.fn(),
    section: settingsState.section,
    setSection: vi.fn((section: string) => {
      settingsState.section = section;
    }),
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
});
