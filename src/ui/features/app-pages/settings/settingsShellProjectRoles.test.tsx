// @vitest-environment jsdom
// Integration: per-project Job roles driven through the Settings shell:
// host Project picker, search rows per project, deep links, and redirects
// from the removed global page.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_APPEARANCE } from "@/lib/appearance";
import type { ProjectRolesPersistenceDoc, ProjectRolesState } from "@/stores/roles/projectRoles";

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
  };
});

vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntime: () => fixture,
  useLensRuntimeOptional: () => fixture,
}));

vi.mock("@/stores/workbench/navigation/NavigationProvider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/workbench/navigation/NavigationProvider")>()),
  useNavigation: () => fixture,
  useNavigationOptional: () => fixture,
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

const { SettingsLinkBridge } = await import("./settingsNavigation");
const { SettingsPage } = await import("../SettingsPage");
const { openSettingsLink } = await import("./settingsLinks");
const {
  clearSettingsContributionsForTest,
  groupSettingsContributions,
  listSettingsContributions,
} = await import("./settingsContribution");
const { registerNativeSettingsContributions } = await import("./nativeSettingsContributions");
const { searchSettings } = await import("./settingsSearch");
const { resetSettingsShellStoreForTest, setSettingsProjectId } = await import("./settingsShellStore");
const { registerProjectRolesPersistence, resetProjectRolesStoreForTest } = await import("@/stores/roles/projectRoles");
const { resetJobRolesStoreForTest } = await import("@/stores/workbench/appChrome/jobRolesSettings");

const PAGE = "project-job-roles";

function Shell() {
  return (
    <>
      <SettingsLinkBridge />
      <SettingsPage />
    </>
  );
}

const highlighted = (row: string) =>
  document.querySelector(`[data-settings-row="${row}"]`)?.getAttribute("data-settings-highlight");

const role = (id: string, label: string) => ({ id, label, icon: "tag" as const, color: "blue" as const });

function seedDisk() {
  const docs = new Map<string, ProjectRolesPersistenceDoc>();
  const doc = (definitions: ReturnType<typeof role>[]): ProjectRolesPersistenceDoc => ({
    exists: true,
    revision: 1,
    definitionsMigrated: true,
    baseSkills: [],
    definitions,
    roles: {},
    jobs: [],
    changes: [],
  });
  docs.set("a", doc([role("builder", "Builder"), role("cartographer", "Cartographer")]));
  docs.set("b", doc([role("builder", "Builder"), role("producer", "Producer")]));
  docs.set("c", doc([role("editor", "Editor")]));
  const read = vi.fn(async (projectId: string) => docs.get(projectId)!);
  const save = async (projectId: string, state: ProjectRolesState) => {
    const next: ProjectRolesPersistenceDoc = {
      ...docs.get(projectId)!,
      revision: docs.get(projectId)!.revision + 1,
      definitions: state.definitions ? [...state.definitions] : [],
    };
    docs.set(projectId, next);
    return next;
  };
  const unregister = registerProjectRolesPersistence({ read, save, importLegacy: save });
  return { read, unregister };
}

describe("per-project Job roles in the Settings shell", () => {
  let disk: ReturnType<typeof seedDisk>;

  beforeEach(() => {
    localStorage.clear();
    resetSettingsShellStoreForTest();
    resetProjectRolesStoreForTest();
    resetJobRolesStoreForTest();
    clearSettingsContributionsForTest();
    registerNativeSettingsContributions();
    disk = seedDisk();
    fixture.set("appearance");
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => {
    cleanup();
    disk.unregister();
    localStorage.clear();
  });

  it("lists Job roles under Lens and drops the global page", () => {
    const lens = groupSettingsContributions(listSettingsContributions()).find((g) => g.id === "lens");
    const pages = lens?.items.map((item) => item.route.pageId) ?? [];
    expect(pages).toContain(PAGE);
    expect(pages).not.toContain("job-roles");
  });

  it("is project-scoped: the picker shows each project's own roles, loading only the picked one", async () => {
    render(<Shell />);
    fireEvent.click(screen.getByTestId(`settings-nav-${PAGE}`));
    await screen.findByTestId("job-role-row-cartographer");
    const picker = screen.getByTestId("settings-project-picker");
    expect(picker.getAttribute("aria-label")).toBe("Project: Atlas");
    expect(screen.queryByTestId("job-role-row-producer")).toBeNull();

    fireEvent.keyDown(picker, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Bravo" }));
    await screen.findByTestId("job-role-row-producer");
    expect(screen.queryByTestId("job-role-row-cartographer")).toBeNull();
    // Sender was never opened, so it was never read.
    expect(disk.read.mock.calls.map(([id]) => id)).toEqual(["a", "b"]);
  });

  it("search finds a role of the picked project and its deep link lands on it", async () => {
    act(() => setSettingsProjectId("b"));
    render(<Shell />);
    fireEvent.click(screen.getByTestId(`settings-nav-${PAGE}`));
    await screen.findByTestId("job-role-row-producer");

    const hit = searchSettings(listSettingsContributions(), "Producer")[0];
    expect(hit).toMatchObject({ pageId: PAGE, section: "roles", row: "role-producer" });

    fixture.set("appearance");
    fireEvent.change(screen.getByRole("combobox", { name: "Find a setting" }), { target: { value: "producer" } });
    fireEvent.click(screen.getByTestId(`settings-finder-hit-core.project-job-roles/roles/role-producer`));
    expect(fixture.get()).toBe(PAGE);
    await waitFor(() => expect(highlighted("role-producer")).toBe("true"));
  });

  it("a deep link naming another project switches the picker and reveals that project's role", async () => {
    render(<Shell />);
    act(() => {
      expect(openSettingsLink(`lens://settings/${PAGE}/roles/role-editor?project=c`)).toBe(true);
    });
    expect(fixture.get()).toBe(PAGE);
    await screen.findByTestId("job-role-row-editor");
    expect(screen.getByTestId("settings-project-picker").getAttribute("aria-label")).toBe("Project: Charlie");
    await waitFor(() => expect(highlighted("role-editor")).toBe("true"));
  });

  it("old global links redirect to the per-project page with the last project picked", async () => {
    act(() => setSettingsProjectId("b"));
    render(<Shell />);
    act(() => {
      expect(openSettingsLink("lens://settings/job-roles")).toBe(true);
    });
    expect(fixture.get()).toBe(PAGE);
    await screen.findByTestId("job-role-row-producer");
    expect(screen.getByTestId("settings-project-picker").getAttribute("aria-label")).toBe("Project: Bravo");

    // Old row ids map to their new ones.
    act(() => {
      expect(openSettingsLink("lens://settings/job-roles/roles/new-role")).toBe(true);
    });
    await waitFor(() => expect(highlighted("add-role")).toBe("true"));

    // A stale setSection("job-roles") also lands on the new page.
    act(() => fixture.set("job-roles"));
    await waitFor(() => expect(fixture.get()).toBe(PAGE));
  });
});
