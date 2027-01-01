// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import {
  __resetPaletteStoreForTest,
  registerPaletteItemSource,
} from "@/stores/palette";
import {
  __resetOverlaysForTest,
  isOverlayKindOpen,
} from "@/stores/workbench/overlays/overlayStore";
import { rankPaletteItems } from "@/ui/workbench/chrome/paletteSearch";
import { useCommandPaletteHotkey } from "@/ui/workbench/chrome/useCommandPaletteHotkey";
import { registerOverlay } from "@/ui/workbench/overlays/overlayRegistry";
import { SettingsContentPane, SettingsPage, SettingsRailPane } from "../SettingsPage";
import { registerOperatorProfileProvider } from "@/stores/extensions/operatorProfile";
import { WholeScreenLeftTarget, WholeScreenOwnerContext, WholeScreenSlotsProvider, useSurfaceLeftTabs } from "@/ui/workbench/wholeScreen";
import { registerNativeSettingsContributions } from "./nativeSettingsContributions";
import { BrowserPage } from "./BrowserPage";
import { ContextExplorerSettingsPage, ExperimentalPage } from "./SettingsPanels";
import {
  clearSettingsContributionsForTest,
  getSettingsContributionById,
  groupSettingsContributions,
  listSettingsContributions,
  registerSettingsContribution,
  type SettingsContribution,
} from "./settingsContribution";
import {
  formatSettingsLink,
  openSettingsLink,
  parseSettingsLink,
} from "./settingsLinks";
import { SettingsLinkBridge, settingsPaletteSource } from "./settingsNavigation";
import { searchSettings } from "./settingsSearch";
import { resetSettingsShellStoreForTest } from "./settingsShellStore";
import {
  getPluginAccessState,
  resetPluginAccessStateForTests,
} from "../plugin-access/pluginAccessStore";

const fake = vi.hoisted(() => {
  let section = "alpha";
  const listeners = new Set<() => void>();
  return {
    get: () => section,
    set: (next: string) => {
      section = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    closeSettings: vi.fn(),
    navTo: vi.fn(),
    projects: [
      { id: "p-a", name: "Atlas" },
      { id: "p-b", name: "Interview demo" },
    ],
  };
});

vi.mock("@/stores/workbench/appChrome", async () => {
  const React = await import("react");
  return {
    useSettings: () => {
      const section = React.useSyncExternalStore(fake.subscribe, fake.get);
      return {
        appearance: DEFAULT_APPEARANCE,
        closeSettings: fake.closeSettings,
        experimental: {
          contextExplorerEnabled: true,
          contextExplorerMaxChars: 24_000,
          contextExplorerShowMetadata: true,
          externalEditorCommand: "",
          editorVim: false,
          editorPreview: false,
        },
        replaceAppearance: vi.fn(),
        section,
        setSection: fake.set,
        updateAppearance: vi.fn(),
        updateExperimental: vi.fn(),
      };
    },
    useThemeLoader: () => ({
      activeThemeId: null,
      enabledSnippets: [],
      error: "",
      openFolder: vi.fn(),
      palettes: [],
      fonts: [],
      presets: [],
      reload: vi.fn(),
      root: "",
      selectTheme: vi.fn(),
      snippets: [],
      themes: [],
      toggleSnippet: vi.fn(),
    }),
  };
});

vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
  useNavigation: () => ({ to: fake.navTo }),
  useNavigationOptional: () => ({ to: fake.navTo }),
}));

vi.mock("@/stores/extensions/extensionRuntime", () => ({
  useProjectsListReader: () => async () => ({ projects: fake.projects }),
}));

// Each test page renders its rows for the host-provided section, like a
// plugin settings surface reading contract.params.
const PAGE_ROWS: Record<string, Record<string, string[]>> = {
  alpha: { main: ["alpha-row"] },
  beta: { look: ["beta-color"], motion: ["beta-motion", "beta-speed"] },
  zeta: { general: ["pinned-projects"], sync: ["projects-sync"] },
  action: { views: ["default-view"] },
  proj: { team: ["team-rules"], themes: ["project-theme"] },
};

const surfaces = vi.hoisted(() => new Map<string, unknown>());

vi.mock("@/stores/extensions", () => ({
  // Stable per surface id, like the real extension registry.
  getExtensionSurface: (_extensionId: string, surfaceId: string) => {
    if (!surfaces.has(surfaceId)) surfaces.set(surfaceId, fakeSurface(surfaceId));
    return surfaces.get(surfaceId);
  },
  getRegisteredExtension: (id: string) => ({
    id,
    name: id,
    description: "",
    status: "installed",
    Icon: ({ className }: { className?: string }) => (
      <span aria-hidden="true" className={["lens-plugin-logo", className].filter(Boolean).join(" ")} />
    ),
  }),
}));

function fakeSurface(surfaceId: string) {
  return {
    extension: { id: "lens.test", name: "Test", description: "", status: "installed", Icon: () => null },
    surface: {
      id: surfaceId,
      label: surfaceId,
      description: "",
      preferredChrome: "main",
      preferredSlot: "main",
      Render: ({ contract }: { contract: { params?: Record<string, unknown> } }) => {
        const params = contract.params ?? {};
        const sections = PAGE_ROWS[surfaceId] ?? {};
        const section =
          typeof params.sectionId === "string" ? params.sectionId : Object.keys(sections)[0]!;
        return (
          <div
            data-testid={`page-${surfaceId}`}
            data-section={section}
            data-project={typeof params.projectId === "string" ? params.projectId : ""}
          >
            {(sections[section] ?? []).map((row) => (
              <div key={row} data-settings-row={row}>
                <button type="button">{row}</button>
              </div>
            ))}
          </div>
        );
      },
    },
  };
}

function page(
  id: string,
  extra: Partial<SettingsContribution> & Pick<SettingsContribution, "owner" | "title">,
): SettingsContribution {
  return {
    id,
    category: "test",
    route: { pageId: id },
    rail: { label: extra.title },
    dataBoundary: { kind: "local" },
    render: { surfaceId: `extension:lens.test:${id}` },
    ...extra,
  };
}

function registerTestPages() {
  registerSettingsContribution(
    page("alpha", {
      owner: "core",
      title: "Alpha",
      rail: { label: "Alpha", order: 10 },
      sections: [{ key: "main", title: "Main" }],
      rows: [{ id: "alpha-row", label: "Alpha toggle", section: "main" }],
    }),
  );
  registerSettingsContribution(
    page("beta", {
      owner: "core",
      title: "Beta",
      rail: { label: "Beta", order: 20 },
      sections: [
        { key: "look", title: "Look" },
        { key: "motion", title: "Motion" },
      ],
      rows: [
        { id: "beta-color", label: "Accent color", section: "look", keywords: ["hue"] },
        { id: "beta-motion", label: "Reduce motion", section: "motion" },
        { id: "beta-speed", label: "Animation speed", section: "motion", keywords: ["tempo"] },
      ],
    }),
  );
  // Same shape as Sender's Projects page (plugin owner, host tabs).
  registerSettingsContribution(
    page("zeta", {
      owner: "plugin:lens.zeta",
      title: "Zeta",
      rail: { label: "Zeta", order: 1 },
      sectionTabs: true,
      sections: [
        { key: "general", title: "General" },
        { key: "sync", title: "Sync" },
      ],
      rows: [
        { id: "pinned-projects", label: "Pinned projects", section: "general" },
        { id: "projects-sync", label: "Projects sync", section: "sync" },
      ],
    }),
  );
  registerSettingsContribution(
    page("action", {
      owner: "plugin:lens.action-board",
      title: "Action Board",
      rail: { label: "Action Board", order: 99 },
      sections: [{ key: "views", title: "Ticket views" }],
      rows: [{ id: "default-view", label: "Default view", section: "views" }],
    }),
  );
  registerSettingsContribution(
    page("proj", {
      owner: "plugin:lens.proj",
      title: "Project settings",
      rail: { label: "Project settings", order: 50 },
      scope: "project",
      sectionTabs: true,
      sections: [
        { key: "team", title: "Team" },
        { key: "themes", title: "Themes" },
      ],
      rows: [
        { id: "team-rules", label: "Team rules", section: "team" },
        { id: "project-theme", label: "Project theme", section: "themes" },
      ],
    }),
  );
}

beforeEach(() => {
  clearSettingsContributionsForTest();
  resetSettingsShellStoreForTest();
  __resetPaletteStoreForTest();
  __resetOverlaysForTest();
  fake.set("alpha");
  fake.navTo.mockClear();
  fake.closeSettings.mockClear();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(cleanup);

describe("grouping and order", () => {
  it("puts Lens pages above the divider by rail order and plugin pages below by name", () => {
    registerTestPages();
    const groups = groupSettingsContributions(listSettingsContributions());
    expect(groups.map((group) => group.label)).toEqual(["Lens", "Plugins"]);
    expect(groups[0]!.items.map((item) => item.rail.label)).toEqual(["Alpha", "Beta"]);
    // Rail order is ignored for plugins: sorted by display name, like revision 9.
    expect(groups[1]!.items.map((item) => item.rail.label)).toEqual([
      "Action Board",
      "Project settings",
      "Zeta",
    ]);
  });

  it("renders the grouped rail with a plugin count and the Find a setting control", () => {
    registerTestPages();
    render(<SettingsRailPane />);
    const lens = screen.getByTestId("settings-nav-group-lens");
    const plugins = screen.getByTestId("settings-nav-group-plugins");
    expect(within(lens).getByText("Lens")).toBeTruthy();
    expect(within(plugins).getByText("Plugins")).toBeTruthy();
    expect(within(plugins).getByText("3")).toBeTruthy();
    expect(
      within(plugins).getAllByRole("button").map((button) => button.textContent),
    ).toEqual(["Action Board", "Project settings", "Zeta"]);
    expect(screen.getByTestId("settings-finder").textContent).toMatch(/Find a setting/);
    expect(screen.getByTestId("settings-nav-alpha").getAttribute("aria-current")).toBe("page");
  });

  it("omits the plugin group when only Lens pages exist", () => {
    registerNativeSettingsContributions();
    expect(groupSettingsContributions(listSettingsContributions()).map((g) => g.id)).toEqual(["lens"]);
  });
});

describe("section registration", () => {
  it("rejects rows that name an undeclared section and duplicate keys", () => {
    expect(() =>
      registerSettingsContribution(
        page("bad", {
          owner: "core",
          title: "Bad",
          sections: [{ key: "a", title: "A" }],
          rows: [{ id: "r", label: "Row", section: "missing" }],
        }),
      ),
    ).toThrow(/undeclared section/);
    expect(() =>
      registerSettingsContribution(
        page("bad2", {
          owner: "core",
          title: "Bad",
          sections: [
            { key: "a", title: "A" },
            { key: "a", title: "Again" },
          ],
        }),
      ),
    ).toThrow(/duplicate section/);
    expect(() =>
      registerSettingsContribution(
        page("bad3", { owner: "core", title: "Bad", sections: [{ key: "a/b", title: "A" }] }),
      ),
    ).toThrow(/one path segment/);
  });

  it("keeps v6-shaped pages (no sections) working", () => {
    registerSettingsContribution(page("plain", { owner: "core", title: "Plain" }));
    fake.set("plain");
    render(<SettingsContentPane />);
    expect(screen.getByTestId("page-plain")).toBeTruthy();
    expect(screen.queryByTestId("settings-section-tabs")).toBeNull();
  });

  it("registers every native v6 page with sections whose row anchors render", () => {
    registerNativeSettingsContributions();
    for (const item of listSettingsContributions()) {
      expect(item.sections?.length, item.id).toBeGreaterThan(0);
      expect(item.rows?.length, item.id).toBeGreaterThan(0);
    }
    const context = getSettingsContributionById("core.context")!;
    const { container, unmount } = render(<ContextExplorerSettingsPage />);
    for (const row of context.rows!) {
      expect(container.querySelector(`[data-settings-row="${row.id}"]`), row.id).not.toBeNull();
    }
    unmount();
    const experimental = getSettingsContributionById("core.experimental")!;
    const second = render(<ExperimentalPage />);
    for (const row of experimental.rows!) {
      expect(second.container.querySelector(`[data-settings-row="${row.id}"]`), row.id).not.toBeNull();
    }
    second.unmount();
    const browser = getSettingsContributionById("core.browser")!;
    const third = render(<BrowserPage />);
    for (const row of browser.rows!) {
      expect(third.container.querySelector(`[data-settings-row="${row.id}"]`), row.id).not.toBeNull();
    }
  });

  it("passes the host section to the page and draws host section tabs", () => {
    registerTestPages();
    fake.set("zeta");
    render(<SettingsContentPane />);
    expect(screen.getByTestId("page-zeta").getAttribute("data-section")).toBe("general");
    fireEvent.click(screen.getByTestId("settings-section-sync"));
    expect(screen.getByTestId("page-zeta").getAttribute("data-section")).toBe("sync");
    expect(screen.getByTestId("settings-section-sync").getAttribute("aria-pressed")).toBe("true");
    // The phone "Section" select drives the same state.
    fireEvent.change(screen.getByLabelText("Section"), { target: { value: "general" } });
    expect(screen.getByTestId("page-zeta").getAttribute("data-section")).toBe("general");
  });
});

describe("shared search", () => {
  it("ranks rows by label and keywords across pages", () => {
    registerTestPages();
    const contributions = listSettingsContributions();
    expect(searchSettings(contributions, "animation")[0]).toMatchObject({
      kind: "row",
      pageId: "beta",
      row: "beta-speed",
      section: "motion",
    });
    expect(searchSettings(contributions, "tempo")[0]?.row).toBe("beta-speed");
    expect(searchSettings(contributions, "nothing-like-this")).toEqual([]);
  });

  it("finds a row on another page and jumps to it with a highlight", async () => {
    registerTestPages();
    render(<SettingsPage />);
    expect(screen.getByTestId("page-alpha")).toBeTruthy();
    fireEvent.click(screen.getByTestId("settings-finder"));
    const dialog = screen.getByTestId("settings-finder-dialog");
    fireEvent.change(within(dialog).getByRole("searchbox", { name: "Find a setting" }), {
      target: { value: "speed" },
    });
    const hit = within(dialog).getByTestId("settings-finder-hit-beta/motion/beta-speed");
    expect(hit.textContent).toContain("Animation speed");
    expect(hit.textContent).toContain("Beta");
    fireEvent.click(hit);

    expect(screen.queryByTestId("settings-finder-dialog")).toBeNull();
    expect(screen.getByTestId("page-beta").getAttribute("data-section")).toBe("motion");
    const row = document.querySelector<HTMLElement>('[data-settings-row="beta-speed"]')!;
    await waitFor(() => expect(row.getAttribute("data-settings-highlight")).toBe("true"));
    expect(row.scrollIntoView).toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(row.querySelector("button")));
  });

  it("Enter in the finder jumps to the top hit", async () => {
    registerTestPages();
    render(<SettingsPage />);
    fireEvent.click(screen.getByTestId("settings-finder"));
    const input = screen.getByRole("searchbox", { name: "Find a setting" });
    fireEvent.change(input, { target: { value: "projects sync" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(
        document.querySelector('[data-settings-row="projects-sync"]')?.getAttribute("data-settings-highlight"),
      ).toBe("true"),
    );
    expect(fake.get()).toBe("zeta");
  });

  it("does not bind '/' in Settings", () => {
    registerTestPages();
    render(<SettingsPage />);
    fireEvent.keyDown(screen.getByTestId("settings-nav-alpha"), { key: "/" });
    expect(screen.queryByTestId("settings-finder-dialog")).toBeNull();
  });

  it("registers Settings rows with the command palette as search-only items", () => {
    registerTestPages();
    const items = settingsPaletteSource.getSnapshot();
    expect(items.find((item) => item.label === "Settings: Animation speed")).toMatchObject({
      hint: "Beta",
      searchOnly: true,
    });
    expect(rankPaletteItems(items, "")).toEqual([]);
    expect(rankPaletteItems(items, "animation speed")[0]?.label).toBe("Settings: Animation speed");
  });
});

function Shell({ children }: { children?: ReactNode }) {
  return (
    <>
      <SettingsLinkBridge />
      <SettingsPage />
      {children}
    </>
  );
}

describe("deep links", () => {
  it("formats and parses lens://settings/<page>/<section>[/<row>]", () => {
    const link = formatSettingsLink({
      pageId: "plugin:lens.projects:preferences",
      section: "sync",
      row: "projects-sync",
    });
    expect(link).toBe("lens://settings/plugin:lens.projects:preferences/sync/projects-sync");
    expect(parseSettingsLink(link)).toEqual({
      pageId: "plugin:lens.projects:preferences",
      section: "sync",
      row: "projects-sync",
    });
    expect(parseSettingsLink("lens://settings/proj/team?project=p-b")).toEqual({
      pageId: "proj",
      section: "team",
      projectId: "p-b",
    });
    expect(parseSettingsLink("lens://project/x/page/y")).toBeNull();
    expect(parseSettingsLink("lens://settings/a/b/c/d")).toBeNull();
  });

  it("opens Settings at the right page, section and row", async () => {
    registerTestPages();
    render(<Shell />);
    let opened = false;
    act(() => {
      opened = openSettingsLink("lens://settings/beta/motion/beta-motion");
    });
    expect(opened).toBe(true);
    expect(fake.navTo).toHaveBeenCalledWith({ kind: "settings" });
    expect(fake.get()).toBe("beta");
    expect(screen.getByTestId("page-beta").getAttribute("data-section")).toBe("motion");
    await waitFor(() =>
      expect(
        document.querySelector('[data-settings-row="beta-motion"]')?.getAttribute("data-settings-highlight"),
      ).toBe("true"),
    );
  });

  it("redirects old Settings > Plugins links to plugin access in the Plugins page", () => {
    resetPluginAccessStateForTests();
    registerTestPages();
    render(<Shell />);
    let opened = false;
    act(() => {
      opened = openSettingsLink("lens://settings/plugins/plugins/plugin-discovery");
    });
    expect(opened).toBe(true);
    expect(fake.navTo).toHaveBeenCalledExactlyOnceWith({ kind: "app-page", page: "extensions" });
    expect(fake.navTo).not.toHaveBeenCalledWith(expect.objectContaining({ viewDefId: "settings" }));
    expect(getPluginAccessState()).toEqual({ tab: "access", review: null, plugin: null, part: null, item: null });
  });

  it("a stale request for the removed Plugins section leaves Settings for the Plugins page", () => {
    resetPluginAccessStateForTests();
    registerTestPages();
    render(<Shell />);
    act(() => fake.set("plugins"));
    expect(fake.get()).not.toBe("plugins");
    expect(fake.navTo).toHaveBeenCalledWith({ kind: "app-page", page: "extensions" });
    expect(getPluginAccessState().tab).toBe("access");
  });

  it("fills the section from the row and rejects unknown pages", async () => {
    registerTestPages();
    render(<Shell />);
    act(() => {
      expect(openSettingsLink({ pageId: "zeta", row: "projects-sync" })).toBe(true);
    });
    expect(screen.getByTestId("page-zeta").getAttribute("data-section")).toBe("sync");
    expect(openSettingsLink("lens://settings/nope/x")).toBe(false);
    expect(openSettingsLink("https://example.com")).toBe(false);
  });

  it("palette items open their row through the same link door", async () => {
    registerTestPages();
    render(<Shell />);
    const unbind = registerPaletteItemSource("lens.settings", settingsPaletteSource);
    const item = settingsPaletteSource
      .getSnapshot()
      .find((entry) => entry.label === "Settings: Default view")!;
    act(() => item.run());
    expect(fake.get()).toBe("action");
    await waitFor(() =>
      expect(
        document.querySelector('[data-settings-row="default-view"]')?.getAttribute("data-settings-highlight"),
      ).toBe("true"),
    );
    unbind();
  });
});

describe("phone drawer", () => {
  it("opens the rail as a drawer from the Settings bar and navigates with it", () => {
    registerTestPages();
    render(<SettingsContentPane />);
    fireEvent.click(screen.getByTestId("settings-section-switcher"));
    const drawer = screen.getByTestId("settings-drawer");
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();
    expect(screen.getByTestId("settings-drawer-dialog")).toBeTruthy();
    expect(within(drawer).getByTestId("settings-drawer-group-lens")).toBeTruthy();
    expect(within(drawer).getByTestId("settings-drawer-group-plugins")).toBeTruthy();
    expect(within(drawer).getByTestId("settings-compact-back")).toBeTruthy();
    fireEvent.click(within(drawer).getByTestId("settings-drawer-zeta"));
    expect(screen.queryByTestId("settings-drawer")).toBeNull();
    expect(fake.get()).toBe("zeta");
  });

  it("closes the drawer with Escape and starts focus on the current page", () => {
    registerTestPages();
    render(<SettingsContentPane />);
    fireEvent.click(screen.getByTestId("settings-section-switcher"));
    expect(document.activeElement).toBe(screen.getByTestId("settings-drawer-alpha"));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByTestId("settings-drawer")).toBeNull();
  });

  it("opens the shared search from the phone search button", () => {
    registerTestPages();
    render(<SettingsContentPane />);
    fireEvent.click(screen.getByRole("button", { name: "Find a setting" }));
    expect(screen.getByTestId("settings-finder-dialog")).toBeTruthy();
  });

  it("gives phone targets 44px", () => {
    const css = readFileSync(resolve(__dirname, "settingsShell.css"), "utf8");
    for (const selector of [
      ".lens-settings-compact-bar .lens-settings-compact-switcher",
      ".lens-settings-compact-bar .lens-settings-compact-search",
      ".lens-settings-drawer .lens-settings-nav-item",
      ".lens-settings-finder-hit",
    ]) {
      const at = [`${selector} {`, `${selector},`].map((needle) => css.indexOf(needle));
      const start = Math.max(...at);
      expect(start, selector).toBeGreaterThan(-1);
      expect(css.slice(start, css.indexOf("}", start)), selector).toMatch(/min-height: 44px/);
    }
  });
});

describe("project-scoped pages", () => {
  it("shows a project picker and keeps the last section per project", async () => {
    registerTestPages();
    fake.set("proj");
    render(<SettingsContentPane />);
    const picker = await screen.findByTestId("settings-project-picker");
    await waitFor(() => expect((picker as HTMLSelectElement).value).toBe("p-a"));
    const pageEl = () => screen.getByTestId("page-proj");
    expect(pageEl().getAttribute("data-project")).toBe("p-a");
    expect(pageEl().getAttribute("data-section")).toBe("team");

    fireEvent.click(screen.getByTestId("settings-section-themes"));
    expect(pageEl().getAttribute("data-section")).toBe("themes");

    fireEvent.change(picker, { target: { value: "p-b" } });
    expect(pageEl().getAttribute("data-project")).toBe("p-b");
    expect(pageEl().getAttribute("data-section")).toBe("team");

    fireEvent.change(picker, { target: { value: "p-a" } });
    expect(pageEl().getAttribute("data-section")).toBe("themes");
  });

  it("deep links can pick the project", async () => {
    registerTestPages();
    render(<Shell />);
    act(() => {
      openSettingsLink("lens://settings/proj/themes/project-theme?project=p-b");
    });
    await waitFor(() =>
      expect(screen.getByTestId("page-proj").getAttribute("data-project")).toBe("p-b"),
    );
    expect(screen.getByTestId("page-proj").getAttribute("data-section")).toBe("themes");
  });
});

describe("Ctrl/⌘K", () => {
  function Hotkey() {
    useCommandPaletteHotkey();
    return null;
  }

  it("still opens the command palette while Settings has focus", () => {
    registerOverlay("command-palette", () => null);
    registerTestPages();
    render(
      <Shell>
        <Hotkey />
      </Shell>,
    );
    screen.getByTestId("settings-nav-beta").focus();
    fireEvent.keyDown(screen.getByTestId("settings-nav-beta"), { key: "k", ctrlKey: true });
    expect(isOverlayKindOpen("command-palette")).toBe(true);
    expect(screen.queryByTestId("settings-finder-dialog")).toBeNull();
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    fireEvent.keyDown(screen.getByTestId("settings-finder"), { key: "k", metaKey: true });
    expect(isOverlayKindOpen("command-palette")).toBe(true);
  });
});

describe("the quiet look", () => {
  beforeEach(() => {
    document.documentElement.dataset.lensLayout = "quiet";
    clearSettingsContributionsForTest();
    resetSettingsShellStoreForTest();
    registerNativeSettingsContributions();
    fake.set("appearance");
  });
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.lensLayout;
  });

  it("finds a setting by its old name, and lands on the row that took its place", async () => {
    render(<SettingsPage />);
    const find = screen.getByRole("combobox", { name: "Find a setting" });
    fireEvent.change(find, { target: { value: "Translucent sidebar" } });
    expect(screen.getAllByRole("option").map(option => option.textContent)).toContain("See-through sidebarAppearance");
    fireEvent.change(find, { target: { value: "UI font size" } });
    fireEvent.keyDown(find, { key: "Enter" });
    await waitFor(() => expect(document.querySelector('[data-settings-row="font-size"]')?.getAttribute("data-settings-highlight")).toBe("true"));
    expect(screen.getByRole("dialog", { name: "Text and chat" })).toBeTruthy();
    expect(screen.queryByTestId("settings-section-typography")).toBeNull();
  });

  it("opens a row that a link names", async () => {
    render(<><SettingsLinkBridge /><SettingsPage /></>);
    act(() => { expect(openSettingsLink("lens://settings/appearance/advanced/themes-folder")).toBe(true); });
    await waitFor(() => expect(document.querySelector('[data-settings-row="themes-folder"]')?.getAttribute("data-settings-highlight")).toBe("true"));
    act(() => { openSettingsLink({ pageId: "appearance", section: "layout", row: "moving-backgrounds" }); });
    await waitFor(() => expect(document.querySelector('[data-settings-row="moving-backgrounds"]')?.getAttribute("data-settings-highlight")).toBe("true"));
  });

  it.each(["quiet", "classic"])("leads the names of before to their place on the one page, %s", async (layout) => {
    document.documentElement.dataset.lensLayout = layout;
    render(<><SettingsLinkBridge /><SettingsPage /></>);
    const panels = [["layout/density", "Text and chat"], ["layout/contrast", "Your own colours"], ["layout/play-the-opening-again", "Movement"], ["themes/import-theme", "More"], ["typography/ui-font-size", "Text and chat"], ["colors/accent", "Your own colours"]] as const;
    for (const [link, name] of panels) {
      act(() => { expect(openSettingsLink(`lens://settings/appearance/${link}`)).toBe(true); });
      expect(await screen.findByRole("dialog", { name }), link).toBeTruthy();
    }
    act(() => { openSettingsLink("lens://settings/appearance/layout/mode"); });
    await waitFor(() => expect(document.querySelector(".lens-look-panel")).toBeNull());
    await waitFor(() => expect(document.querySelector('[data-settings-row="mode"]')?.getAttribute("data-settings-highlight")).toBe("true"));
  });

  it("leaves the other themes their own pages", () => {
    document.documentElement.dataset.lensLayout = "classic";
    render(<SettingsPage />);
    expect(screen.getAllByTestId("settings-finder").length).toBe(1);
    expect(screen.queryByRole("combobox", { name: "Find a setting" })).toBeNull();
  });

  it("shows icons, featured profile, branch lines for Nexus children, and omits Back to Lens in the wide rail", () => {
    registerSettingsContribution(
      page("plugin:lens.nexus:settings", {
        owner: "plugin:lens.nexus",
        title: "Nexus",
        rail: { label: "Nexus", order: 12 },
      }),
    );
    registerSettingsContribution(
      page("plugin:lens.nexus:providers", {
        owner: "plugin:lens.nexus",
        title: "Provider Management",
        rail: {
          label: "Provider Management",
          icon: "KeyRound",
          order: 13,
          parentId: "plugin:lens.nexus:settings",
        },
      }),
    );
    registerSettingsContribution(
      page("plugin:lens.nexus:machines-devices", {
        owner: "plugin:lens.nexus",
        title: "Machines and Devices",
        rail: {
          label: "Machines and Devices",
          icon: "Network",
          order: 14,
          parentId: "plugin:lens.nexus:settings",
        },
      }),
    );
    registerSettingsContribution(
      page("plugin:lens.action-board:settings", {
        owner: "plugin:lens.action-board",
        title: "Action Board",
        rail: { label: "Action Board", order: 50 },
      }),
    );

    function WideRail() {
      const brought = useSurfaceLeftTabs("settings")[0];
      return (
        <aside data-testid="wide-rail">
          {brought ? <WholeScreenLeftTarget owner="settings" tabId={brought.id} /> : null}
        </aside>
      );
    }

    const profileSnapshot = {
      status: "ready" as const,
      connected: true,
      profile: {
        id: "h_owner01",
        internalName: "host-owner",
        displayName: "Studio Owner",
        name: "Studio Owner",
        avatar: { kind: "identicon" as const, seed: "seed-1" },
        email: "",
        revision: 1,
        source: "http://127.0.0.1:4100",
      },
      fallbackName: "host-owner",
      devicesStatus: "ready" as const,
      passkeys: [],
      devices: [],
      error: null,
      devicesError: null,
    };
    const unregisterProfile = registerOperatorProfileProvider({
      getSnapshot: () => profileSnapshot,
      subscribe: () => () => undefined,
      refresh: async () => undefined,
      updateProfile: async () => {
        throw new Error("not used");
      },
      revokeDevice: async () => undefined,
      revokePasskey: async () => undefined,
      openMachinesAndDevices: () => undefined,
    });

    try {
      render(
        <WholeScreenSlotsProvider>
          <WideRail />
          <WholeScreenOwnerContext.Provider value={{ surfaceId: "settings", wholeScreen: false, ownsLeftRail: true, ownsRightDrawer: false }}>
            <SettingsPage />
          </WholeScreenOwnerContext.Provider>
        </WholeScreenSlotsProvider>,
      );

      const rail = screen.getByTestId("wide-rail");

      // Featured profile entry: 34px face, "You" label, name beneath it, hairline, no "Lens" heading above it.
      const profileRow = within(rail).getByTestId("settings-nav-profile");
      expect(profileRow.getAttribute("data-featured")).toBe("true");
      expect(profileRow.querySelector(".lens-lr-face .lens-operator-face")).not.toBeNull();
      expect(profileRow.querySelector(".lens-lr-featured-name")?.textContent).toBe("You");
      expect(profileRow.querySelector(".lens-lr-featured-sub")?.textContent).toBe("Studio Owner");
      expect(rail.querySelector("hr.lens-lr-sep")).not.toBeNull();
      expect(within(rail).queryByRole("heading", { name: "Lens" })).toBeNull();
      expect(within(rail).getByRole("heading", { name: "Plugins" })).toBeTruthy();

      // Icons on regular lines and plugin marks.
      expect(within(rail).getByTestId("settings-nav-appearance").querySelector(".lens-lr-mark svg")).not.toBeNull();
      expect(
        within(rail)
          .getByTestId("settings-nav-plugin:lens.nexus:settings")
          .querySelector(".lens-lr-mark .lens-plugin-logo"),
      ).not.toBeNull();
      expect(
        within(rail)
          .getByTestId("settings-nav-plugin:lens.action-board:settings")
          .querySelector(".lens-lr-mark svg"),
      ).not.toBeNull();

      // Indented Nexus children: no icon, branch lines with middle/end markers.
      const providersRow = within(rail).getByTestId("settings-nav-plugin:lens.nexus:providers");
      const machinesRow = within(rail).getByTestId("settings-nav-plugin:lens.nexus:machines-devices");
      expect(providersRow.getAttribute("data-branch")).toBe("middle");
      expect(providersRow.querySelector(".lens-lr-mark")).toBeNull();
      expect(providersRow.querySelector(".lens-lr-branch")).not.toBeNull();
      expect(machinesRow.getAttribute("data-branch")).toBe("end");
      expect(machinesRow.querySelector(".lens-lr-mark")).toBeNull();
      expect(machinesRow.querySelector(".lens-lr-branch")).not.toBeNull();

      // No "Back to Lens" button in the wide rail.
      expect(within(rail).queryByRole("button", { name: "Back to Lens" })).toBeNull();

      // Opening "You" keeps the page title "Your profile".
      fireEvent.click(profileRow);
      expect(screen.getByRole("heading", { level: 1, name: "Your profile" })).toBeTruthy();

      // Searching "profile" finds "You" with its icon.
      const find = within(rail).getByLabelText("Find a setting");
      fireEvent.change(find, { target: { value: "profile" } });
      const profileHit = within(rail).getByTestId("settings-finder-hit-core.profile");
      expect(profileHit.textContent).toBe("You");
      expect(profileHit.querySelector(".lens-lr-mark svg")).not.toBeNull();

      // Search hits on other pages carry icons too.
      fireEvent.change(find, { target: { value: "Appearance" } });
      const hit = within(rail).getByTestId("settings-finder-hit-core.appearance");
      expect(hit.querySelector(".lens-lr-mark svg")).not.toBeNull();
    } finally {
      unregisterProfile();
    }
  });
});
