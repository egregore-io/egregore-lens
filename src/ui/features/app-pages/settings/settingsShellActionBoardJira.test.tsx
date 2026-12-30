// @vitest-environment jsdom
// Integration: phase 2, the Action Board settings page and each
// project's Jira routing, registered by the real bundled lens.action-board
// extension and driven through the Settings shell.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import { fakeJiraDoor } from "@/ui/extensions/action-board/jira/jiraFakeDoor.testkit";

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
    projects: { list: vi.fn(async () => ({ projects: [
      { id: "a", name: "Atlas" }, { id: "b", name: "Bravo" }, { id: "c", name: "Charlie" },
    ] })) },
    board: {} as Record<string, unknown>,
  };
});

vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntime: () => fixture,
  useLensRuntimeOptional: () => fixture,
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useNavigation: () => fixture,
  currentActionItemsDoor: () => fixture.board,
  currentActionItemsVisit: () => 1,
  captureBoardIntent: () => 1,
  boardIntentCurrent: () => true,
  dispatchBoardGesture: (_intent: unknown, write: () => Promise<unknown>) => write(),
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
const { SettingsLinkBridge } = await import("./settingsNavigation");
const { SettingsPage } = await import("../SettingsPage");
const { getSettingsContributionByPageId, groupSettingsContributions, listSettingsContributions } = await import("./settingsContribution");
const { searchSettings } = await import("./settingsSearch");
const { resetSettingsShellStoreForTest } = await import("./settingsShellStore");

const BOARD = "plugin:lens.action-board:settings";
const ROUTING = "plugin:lens.action-board:jira-routing";

function Shell() {
  return (
    <>
      <SettingsLinkBridge />
      <SettingsPage />
    </>
  );
}

/** Chooses from the button that shows the present choice. */
async function pick(name: RegExp, choice: string) {
  fireEvent.keyDown(screen.getByRole("button", { name }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: choice }));
}

const highlighted = (row: string) =>
  document.querySelector(`[data-settings-row="${row}"]`)?.getAttribute("data-settings-highlight");

describe("Action Board settings and Jira routing in the Settings shell", () => {
  beforeEach(() => {
    expect(bundledExtensions.some((item) => item.id === "lens.action-board")).toBe(true);
    resetSettingsShellStoreForTest();
    const { door } = fakeJiraDoor();
    fixture.board = {
      ...door,
      getSyncConfig: vi.fn(async (pluginId: string) => ({ ok: true, pluginId, mode: "local_only", conflictsCount: 0, lastSyncMs: null, replicaStatus: null })),
      setSyncConfig: vi.fn(async (pluginId: string, mode: string) => ({ ok: true, pluginId, mode, conflictsCount: 0, lastSyncMs: null, replicaStatus: null })),
    };
    fixture.set("appearance");
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("registers Action Board (Ticket views / Jira / Sync) and keeps Jira routing out of the rail", () => {
    const board = getSettingsContributionByPageId(BOARD);
    expect(board).toMatchObject({ owner: "plugin:lens.action-board", sectionTabs: true, scope: "workspace" });
    expect(board?.sections?.map((s) => s.key)).toEqual(["views", "jira", "sync"]);
    const routing = getSettingsContributionByPageId(ROUTING);
    expect(routing).toMatchObject({ scope: "project", rail: { hidden: true } });
    const plugins = groupSettingsContributions(listSettingsContributions()).find((g) => g.id === "plugins");
    expect(plugins?.items.map((item) => item.route.pageId)).toContain(BOARD);
    expect(plugins?.items.map((item) => item.route.pageId)).not.toContain(ROUTING);
  });

  it("search finds the Jira and Default view rows", () => {
    const list = listSettingsContributions();
    const jira = searchSettings(list, "Jira").map((hit) => hit.key);
    expect(jira).toContain(`${BOARD}/jira/jira-connections`);
    expect(jira).toContain(`${ROUTING}/routing/jira-connection`);
    expect(searchSettings(list, "Default view")[0]).toMatchObject({ pageId: BOARD, row: "default-view", section: "views" });
    expect(searchSettings(list, "status mapping")[0]).toMatchObject({ pageId: ROUTING, row: "status-mapping" });
  });

  it("Find a setting jumps to Default view and highlights it", async () => {
    render(<Shell />);
    fireEvent.change(screen.getByRole("combobox", { name: "Find a setting" }), { target: { value: "default view" } });
    fireEvent.click(screen.getByTestId(`settings-finder-hit-${BOARD}/views/default-view`));
    expect(fixture.get()).toBe(BOARD);
    await waitFor(() => expect(highlighted("default-view")).toBe("true"));
  });

  it("Board sync lives in Action Board > Sync, global, with its note", async () => {
    render(<Shell />);
    fireEvent.click(screen.getByTestId(`settings-nav-${BOARD}`));
    fireEvent.click(screen.getByTestId("settings-section-sync"));
    expect(await screen.findByText("Never")).toBeTruthy();
    expect(screen.getByText("For all projects.")).toBeTruthy();
    expect(fixture.board.getSyncConfig).toHaveBeenCalledWith("lens.action-board");
    await pick(/^Keep the board on: /, "Your own server");
    await waitFor(() => expect(fixture.board.setSyncConfig).toHaveBeenCalledWith("lens.action-board", "self_hosted"));
  });

  it("Used by deep-links to the project's routing, with the project picked and the row revealed", async () => {
    render(<Shell />);
    act(() => fixture.set(BOARD));
    fireEvent.click(screen.getByTestId("settings-section-jira"));
    const healthy = await waitFor(() => {
      const row = document.querySelector<HTMLElement>('[data-connection="c1"]');
      expect(row).toBeTruthy();
      return row!;
    });
    fireEvent.click(healthy);
    fireEvent.click(await screen.findByRole("button", { name: "Bravo" }));
    expect(fixture.get()).toBe(ROUTING);
    await waitFor(() => expect(screen.getByTestId("settings-project-picker").getAttribute("aria-label")).toBe("Project: Bravo"));
    expect(await screen.findByRole("heading", { level: 1, name: "Bravo in Jira" })).toBeTruthy();
    await waitFor(() => expect(highlighted("jira-connection")).toBe("true"));
    expect(screen.getByRole("button", { name: /^Connection: / }).textContent).not.toBe("Nowhere");
    // The rail marks the owner's page while the hidden routing page is open.
    expect(screen.getByTestId(`settings-nav-${BOARD}`).getAttribute("aria-current")).toBe("page");
  });

  it("Ticket views keep the board's real view names on this device", async () => {
    render(<Shell />);
    act(() => fixture.set(BOARD));
    fireEvent.click(screen.getByTestId("settings-section-views"));
    await pick(/^Open a board as: /, "Board");
    expect(screen.getByRole("button", { name: "Open a board as: Board" })).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("lens:extension:action-board:ticket-view-prefs.v1") ?? "{}")).toMatchObject({ defaultView: "kanban" });
    fireEvent.click(screen.getByRole("switch", { name: "Show archived tasks" }));
    expect(JSON.parse(localStorage.getItem("lens:extension:action-board:ticket-view-prefs.v1") ?? "{}")).toMatchObject({ showArchived: false });
  });
});
