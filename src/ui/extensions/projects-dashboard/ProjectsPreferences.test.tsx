// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectsPreferences } from "./ProjectsPreferences";
import { readRailWidth } from "./overviewWidth";
import { useHomePins } from "./ProjectsHomeCardsModel";
import { projectsDashboardViewRef } from "./projectsDashboardNavigation";

const fixture = vi.hoisted(() => ({
  projects: { list: vi.fn() }, to: vi.fn(),
  board: { getSyncConfig: vi.fn(async () => ({ ok: true, mode: "local_only", conflictsCount: 0 })) },
}));
vi.mock("@/runtime", () => ({ useLensRuntime: () => fixture }));
vi.mock("@/ui/extensions/host", async importOriginal => ({
  ...await importOriginal<typeof import("@/ui/extensions/host")>(),
  useNavigation: () => fixture,
  currentActionItemsDoor: () => fixture.board,
  currentActionItemsVisit: () => 1,
  captureBoardIntent: () => 1,
}));
afterEach(() => { cleanup(); localStorage.clear(); vi.clearAllMocks(); });

it("shares pins with home and opens the selected project's settings", async () => {
  fixture.projects.list.mockResolvedValue({ projects: [
    { id: "a", name: "Atlas" }, { id: "b", name: "Hidden", status: "archived" },
  ] });
  function Observer() { return <div>{useHomePins().pins.has("a") && "Pinned on Home"}</div>; }
  render(<><ProjectsPreferences /><Observer /></>);
  const pin = await screen.findByRole("switch", { name: "Atlas" });
  expect(screen.queryByText("Hidden")).toBeNull();
  fireEvent.click(pin);
  expect(screen.getByText("Pinned on Home")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /Atlas Project settings/ }));
  expect(fixture.to).toHaveBeenCalledWith(projectsDashboardViewRef("a", { tab: "roles", page: null }));
});

it("saves and resets the same width the overview reads without fetching projects", () => {
  render(<ProjectsPreferences section="appearance" />);
  fireEvent.change(screen.getByRole("slider"), { target: { value: "472" } });
  expect(readRailWidth()).toBe(472);
  fireEvent.click(screen.getByRole("button", { name: "Reset width" }));
  expect(readRailWidth()).toBe(416);
  expect(fixture.projects.list).not.toHaveBeenCalled();
});

it("reads only the Projects sync mode", async () => {
  render(<ProjectsPreferences section="sync" />);
  await screen.findByText("Never synced");
  expect(fixture.board.getSyncConfig.mock.calls).toEqual([["lens.projects"]]);
  expect(fixture.projects.list).not.toHaveBeenCalled();
});

it("follows a host section without duplicating navigation or fetching the general list", async () => {
  const { container, rerender } = render(<ProjectsPreferences section="appearance" />);
  expect(container.querySelector('[data-settings-row="overview-width"]')).toBeTruthy();
  expect(screen.queryByRole("navigation")).toBeNull();
  rerender(<ProjectsPreferences section="sync" />);
  await screen.findByText("Never synced");
  expect(container.querySelector('[data-settings-row="projects-sync"]')).toBeTruthy();
  expect(screen.queryByRole("slider")).toBeNull();
  expect(fixture.projects.list).not.toHaveBeenCalled();
});

it("renders a row-shaped PageComing status while loading projects", () => {
  fixture.projects.list.mockReturnValue(new Promise(() => undefined));
  render(<ProjectsPreferences />);
  const status = screen.getByRole("status");
  expect(status.getAttribute("aria-busy")).toBe("true");
  expect(status.getAttribute("data-shape")).toBe("rows");
  expect(status.textContent).toContain("Loading projects…");
});
