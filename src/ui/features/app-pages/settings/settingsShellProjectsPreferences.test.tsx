// @vitest-environment jsdom
// Integration: Timber's T-1785 Projects preferences page, registered by the real
// bundled lens.projects extension, driven through the T-1768 Settings shell.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import { rankPaletteItems } from "@/ui/workbench/chrome/paletteSearch";

const fixture = vi.hoisted(() => {
  let section = "appearance";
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
    to: vi.fn(),
    projects: { list: vi.fn(async () => ({ projects: [{ id: "a", name: "Atlas" }] })) },
    board: { getSyncConfig: vi.fn(async () => ({ ok: true, mode: "local_only", conflictsCount: 0 })) },
  };
});

vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntime: () => fixture,
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useNavigation: () => fixture,
  currentActionItemsDoor: () => fixture.board,
  currentActionItemsVisit: () => 1,
  captureBoardIntent: () => 1,
}));

vi.mock("@/stores/workbench/navigation/NavigationProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/workbench/navigation/NavigationProvider")>()),
  useNavigation: () => fixture,
}));

vi.mock("@/stores/workbench/appChrome", async (importOriginal) => {
  const React = await import("react");
  return {
    ...(await importOriginal<typeof import("@/stores/workbench/appChrome")>()),
    useSettings: () => {
      const section = React.useSyncExternalStore(fixture.subscribe, fixture.get);
      return {
        appearance: DEFAULT_APPEARANCE,
        closeSettings: vi.fn(),
        section,
        setSection: fixture.set,
      };
    },
  };
});

const { bundledExtensions } = await import("@/ui/extensions/bundled");
const { SettingsLinkBridge, settingsPaletteSource } = await import("./settingsNavigation");
const { SettingsPage } = await import("../SettingsPage");
const { getSettingsContributionByPageId } = await import("./settingsContribution");
const { openSettingsLink } = await import("@/ui/extensions/host");
const { resetSettingsShellStoreForTest } = await import("./settingsShellStore");

const PAGE = "plugin:lens.projects:preferences";

function Shell() {
  return (
    <>
      <SettingsLinkBridge />
      <SettingsPage />
    </>
  );
}

describe("Projects preferences in the shell", () => {
  beforeEach(() => {
    expect(bundledExtensions.some((item) => item.id === "lens.projects")).toBe(true);
    resetSettingsShellStoreForTest();
    fixture.set("appearance");
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("registers through registerSettingsContribution with the C15 section shape", () => {
    const page = getSettingsContributionByPageId(PAGE);
    expect(page).toMatchObject({
      owner: "plugin:lens.projects",
      sectionTabs: true,
      render: { surfaceId: "extension:lens.projects:projects-preferences" },
    });
    expect(page?.sections?.map((section) => section.key)).toEqual(["general", "appearance", "sync"]);
    expect(page?.rows?.map((row) => row.id)).toEqual([
      "pinned-projects",
      "project-links",
      "overview-width",
      "projects-sync",
    ]);
  });

  it("sits in the Plugins group and drives the page with host section tabs", async () => {
    render(<Shell />);
    const plugins = screen.getByTestId("settings-nav-group-plugins");
    fireEvent.click(within(plugins).getByTestId(`settings-nav-${PAGE}`));
    expect(screen.getByTestId("settings-section-tabs")).toBeTruthy();
    // Host tabs replace the page's own fallback section nav.
    expect(screen.queryByRole("navigation", { name: "Projects preferences" })).toBeNull();
    fireEvent.click(screen.getByTestId("settings-section-appearance"));
    await waitFor(() => {
      expect(document.querySelector('[data-settings-row="overview-width"]')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("settings-section-sync"));
    await screen.findByText("Never synced");
    expect(document.querySelector('[data-settings-row="projects-sync"]')).toBeTruthy();
  });

  it("rail search finds his row on another page and highlights it", async () => {
    render(<Shell />);
    fireEvent.click(screen.getByTestId("settings-finder"));
    fireEvent.change(screen.getByRole("searchbox", { name: "Find a setting" }), {
      target: { value: "overview column" },
    });
    fireEvent.click(screen.getByTestId(`settings-finder-hit-${PAGE}/appearance/overview-width`));
    expect(fixture.get()).toBe(PAGE);
    await waitFor(() =>
      expect(
        document.querySelector('[data-settings-row="overview-width"]')?.getAttribute("data-settings-highlight"),
      ).toBe("true"),
    );
  });

  it("palette 'Settings: …' entries and lens://settings links land on his rows", async () => {
    render(<Shell />);
    const item = rankPaletteItems(settingsPaletteSource.getSnapshot(), "projects sync")[0];
    expect(item).toMatchObject({ label: "Settings: Projects sync", hint: "Projects" });
    act(() => item!.run());
    await waitFor(() =>
      expect(
        document.querySelector('[data-settings-row="projects-sync"]')?.getAttribute("data-settings-highlight"),
      ).toBe("true"),
    );
    expect(fixture.to).toHaveBeenCalledWith({ kind: "takeover", viewDefId: "settings", params: {} });

    fixture.set("appearance");
    act(() => {
      expect(openSettingsLink(`lens://settings/${PAGE}/general/pinned-projects`)).toBe(true);
    });
    expect(screen.getByTestId("settings-section-general").getAttribute("aria-pressed")).toBe("true");
    // The General rows wait for the projects list; the host retries until they mount.
    await waitFor(() =>
      expect(
        document.querySelector('[data-settings-row="pinned-projects"]')?.getAttribute("data-settings-highlight"),
      ).toBe("true"),
    );
  });
});
