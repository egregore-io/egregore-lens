// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerAgentHealthSource, type PersistedActionItem, type ProjectMeta } from "@/ui/extensions/host";
import { ProjectHomeIndex } from "@/ui/features/projects/rail/ProjectHomeIndex";
import { ProjectsNeedsBadge } from "./ProjectsNeedsBadge";
import { ProjectsRoomFigures } from "./ProjectsRoomList";
import { useProjectsHomeRail } from "./projectsHomeCounts";
import { ProjectsHome, type ProjectReturn } from "./ProjectsHome";
import { wearShipped } from "@/ui/theme-views/wearForTests";

const mocks = vi.hoisted(() => ({
  overlay: vi.fn(),
  update: vi.fn(async (id: string) => ({ id })),
  runtime: {
    sessions: { list: async () => ({ sessions: [] }) },
    projects: { getManager: async () => ({ status: "unset", project_id: "p1", link: null }) },
  },
  fleet: { members: [], links: [], open: () => {}, manager: null, working: 0, refreshLinks: () => {}, loaded: true, isCurrent: () => true },
}));
vi.mock("@/runtime", async original => ({ ...(await original<object>()), useLensRuntime: () => mocks.runtime }));
vi.mock("./useProjectOpenDecisions", () => ({ useProjectOpenDecisions: () => ({ view: { state: "current", decisions: [] } }) }));
vi.mock("./ProjectRailAgentsChannels", () => ({ useProjectRailAgentsChannels: () => ({ ready: false, header: null, body: null }) }));
vi.mock("./useProjectActivity", () => ({ useProjectActivity: () => ({ items: [], loading: false, error: null }) }));
vi.mock("./ProjectsHomeFleet", async original => ({ ...(await original<object>()), useProjectsHomeFleet: () => mocks.fleet }));
vi.mock("@/ui/extensions/host", async original => ({
  ...(await original<object>()),
  TaskDiscussionSummaries: Object.assign(({ children }: { children: React.ReactNode }) => children, { useProject: () => ({ threads: [] }) }),
  projectActionables: () => [],
  useActionColumnScopes: () => {},
  useActionColumnsRevision: () => 0,
  openOverlay: mocks.overlay,
  updateProject: mocks.update,
}));

const project = (id: string, name: string, more = {}) =>
  ({ id, name, status: "active", session_count: 0, created_at: Date.now(), updated_at: Date.now(), ...more }) as ProjectMeta;
const projects = [project("p1", "Harbor", { description: "Boats." }), project("p2", "Lantern"), project("p3", "Finished", { status: "archived" })];
const ticket = (id: string, more = {}) => ({
  id, ref: `T-${id}`, title: `Ticket ${id}`, status: "in_progress", egregoreProjectId: "p1", assignee: { id: "" }, updatedAt: Date.now(), ...more,
}) as unknown as PersistedActionItem;
const tickets = [ticket("1"), ticket("2", { blocked: true })];
const open = vi.fn();
const go = vi.fn();
const rail = <ProjectHomeIndex homePaneId="home" open groups={[]} error={null} onCreateProject={vi.fn()} onOpenProjectDashboard={go} />;
const page = (more: Partial<Parameters<typeof ProjectsHome>[0]> = {}) => <ProjectsHome projects={projects} actions={tickets} actionsUnavailable={false}
  projectsLoaded homePaneId="home" homeActive onOpenProject={open} onOpenItem={vi.fn()} {...more} />;
const home = (more: Parameters<typeof page>[0] = {}) => <>{rail}{page(more)}</>;

beforeEach(() => { document.documentElement.dataset.lensLayout = "quiet"; });
afterEach(async () => { cleanup(); await wearShipped(null); delete document.documentElement.dataset.lensLayout; localStorage.clear(); vi.clearAllMocks(); });
const list = () => within(screen.getByRole("navigation", { name: "Projects" }));
const entry = (name: RegExp) => list().getByRole("button", { name });

it("draws the list and its page for Obsidian Deco only, and follows the theme while open", async () => {
  render(home());
  expect(screen.getByRole("heading", { level: 1, name: "Nothing needs you" })).toBeTruthy();
  await act(async () => { document.documentElement.dataset.lensLayout = "classic"; });
  expect(screen.getByRole("heading", { name: "Projects Center" })).toBeTruthy();
  expect(screen.queryByRole("navigation", { name: "Projects" })).toBeNull();
});

it("lists the projects once, in the rail, and shows the chosen one on the page", () => {
  render(home());
  expect(screen.getAllByRole("searchbox")).toHaveLength(1);
  expect(screen.queryByTitle("Choose a project")).toBeNull();
  expect(entry(/^Today/).getAttribute("aria-current")).toBe("page");
  fireEvent.click(entry(/^Harbor/));
  const shown = within(screen.getByRole("region", { name: "Harbor" }));
  expect(shown.getByRole("heading", { name: "Harbor" })).toBeTruthy();
  expect(shown.getByText("Boats.")).toBeTruthy();
  expect(shown.getByRole("button", { name: /Ticket 2/ }).textContent).toContain("Blocked");
  fireEvent.click(shown.getByRole("button", { name: /Go to project/ }));
  expect(open).toHaveBeenCalledWith("p1", expect.anything());
  fireEvent.keyDown(entry(/^Harbor/), { key: "ArrowDown" });
  expect(document.activeElement).toBe(entry(/^Lantern/));
  expect(entry(/^Lantern/).getAttribute("aria-current")).toBe("page");
  fireEvent.click(screen.getByRole("button", { name: "Today" }));
  expect(entry(/^Today/).getAttribute("aria-current")).toBe("page");
});

it("finds, clears, pins, makes a project and brings one back", async () => {
  render(home());
  const find = screen.getByRole<HTMLInputElement>("searchbox", { name: "Filter projects" });
  fireEvent.change(find, { target: { value: "lan" } });
  expect(list().queryByRole("button", { name: /^Harbor/ })).toBeNull();
  fireEvent.keyDown(find, { key: "Enter" });
  expect(open).toHaveBeenCalledWith("p2", expect.anything());
  fireEvent.change(find, { target: { value: "zzz" } });
  expect(screen.getByRole("status").textContent).toContain("No project fits “zzz”.");
  fireEvent.click(screen.getByRole("button", { name: "Show all" }));
  fireEvent.click(entry(/^Lantern/));
  fireEvent.click(screen.getByRole("button", { name: "Pin Lantern" }));
  expect(list().getAllByRole("button").findIndex(button => /^Lantern/.test(button.textContent!))).toBeLessThan(
    list().getAllByRole("button").findIndex(button => /^Harbor/.test(button.textContent!)));
  fireEvent.click(screen.getByRole("button", { name: "Pin Lantern" }));
  fireEvent.click(screen.getByRole("button", { name: "New project" }));
  expect(mocks.overlay).toHaveBeenCalledWith({ kind: "create-project" });
  fireEvent.click(screen.getByRole("button", { name: /Archived/ }));
  fireEvent.click(screen.getByRole("button", { name: "Restore Finished" }));
  await waitFor(() => expect(mocks.update).toHaveBeenCalledWith("p3", expect.objectContaining({ status: "active" })));
});

it("comes back as it was left: what was looked for, the page, and the focus", async () => {
  const returnTo: { current: ProjectReturn | null } = { current: null };
  const view = render(home({ returnTo }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "harbor" } });
  fireEvent.click(entry(/^Harbor/));
  fireEvent.click(screen.getByRole("button", { name: /Go to project/ }));
  expect(returnTo.current).toMatchObject({ project: "p1", page: "p1", query: "harbor" });
  view.unmount();
  render(home({ returnTo }));
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("harbor");
  await waitFor(() => expect(document.activeElement).toBe(entry(/^Harbor/)));
  expect(entry(/^Harbor/).getAttribute("aria-current")).toBe("page");
});

it("claims nothing before the projects are read, and welcomes the first one", () => {
  const view = render(home({ projects: [], projectsLoaded: false }));
  expect(screen.getByRole("status").textContent).toContain("Loading projects…");
  expect(screen.queryByText("Nothing needs you")).toBeNull();
  view.rerender(home({ actionsUnavailable: true }));
  expect(screen.getByRole("heading", { level: 1, name: "Not everything is read yet" })).toBeTruthy();
  view.rerender(home({ projects: [] }));
  fireEvent.click(screen.getAllByRole("button", { name: "New project" }).at(-1)!);
  expect(mocks.overlay).toHaveBeenCalledWith({ kind: "create-project" });
  fireEvent.click(screen.getByRole("button", { name: "What can Lens do?" }));
  expect(screen.getByRole("region", { name: "Project setup" })).toBeTruthy();
});

it("counts agents that take no messages as one matter on the page, in its list and in the rail alike", async () => {
  const alert = (name: string) => ({ key: name, kind: "unreachable", title: "", agent: { name, harnessLabel: "" }, sinceMs: 1 }) as const;
  const alerts = [alert("Miller"), alert("Porter")];
  const stop = registerAgentHealthSource({ getSnapshot: () => alerts, subscribe: () => () => {} });
  const Rail = () => <output aria-label="Rail">{useProjectsHomeRail("home").total}</output>;
  try {
    render(<>{home()}<Rail /><ProjectsNeedsBadge homePaneId="home" projects={projects} sessions={null}>
      {count => <output aria-label="Badge">{count}</output>}</ProjectsNeedsBadge></>);
    expect(screen.getByRole("heading", { level: 1, name: "One thing needs you" })).toBeTruthy();
    const numbers = () => ["Rail", "Badge"].map(name => screen.getByRole("status", { name }).textContent);
    expect(numbers()).toEqual(["1", "1"]);
    await act(async () => { document.documentElement.dataset.lensLayout = "classic"; });
    expect(numbers()).toEqual(["2", "2"]);
  } finally { stop(); }
});

it("opens a project in the rail to its agents, with its menu, and leaves the page alone", async () => {
  render(home());
  const open = list().getByRole("button", { name: "Show the agents of Harbor" });
  fireEvent.click(open);
  expect(list().getByRole("group", { name: "Harbor Fleet" })).toBeTruthy();
  expect(entry(/^Today/).getAttribute("aria-current")).toBe("page");
  fireEvent.contextMenu(entry(/^Harbor/));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Go to project" }));
  expect(go).toHaveBeenCalledWith("p1", expect.anything());
});

it("without the rail's list its title opens the same list, and the folded rail has the figures", async () => {
  render(<><ProjectsRoomFigures paneId="home" instead="One icon" />{page()}</>);
  expect(screen.queryByText("One icon")).toBeNull();
  const figures = within(screen.getByRole("region", { name: "Projects" }));
  fireEvent.click(figures.getByRole("button", { name: /^Harbor: 1 blocked/ }));
  const title = within(screen.getByRole("heading", { level: 1 })).getByRole("button", { name: "Harbor" });
  fireEvent.click(title);
  const menu = within(await screen.findByRole("dialog", { name: "Choose a project" }));
  expect(menu.getByRole("searchbox")).toBeTruthy();
  expect(menu.getByRole("button", { name: /Archived/ })).toBeTruthy();
  fireEvent.click(menu.getByRole("button", { name: /^Lantern/ }));
  expect(screen.queryByRole("dialog", { name: "Choose a project" })).toBeNull();
  expect(figures.getByRole("button", { name: /^Lantern/ }).getAttribute("aria-current")).toBe("page");
  fireEvent.click(figures.getByRole("button", { name: /^Today/ }));
  expect(screen.getByRole("button", { name: "Today", expanded: false })).toBeTruthy();
});

/** The themes that arrange this page themselves. */
const DRAWN = ["obsidian-starlight", "paper"];

it.each(DRAWN)("leaves both pages to a theme that draws them, and everything still works there (%s)", async (theme) => {
  await wearShipped(theme);
  render(page({ projects: [...projects, project("p4", "Mill"), project("p5", "Bridge"), project("p6", "Tower")] }));
  expect(document.querySelector(".projects-today, .projects-room-picture")).toBeNull();
  expect(screen.getByRole("heading", { level: 1, name: "Nothing needs you" })).toBeTruthy();
  const covers = () => screen.getAllByRole("button", { name: /No open tickets|1 blocked/ });
  expect(covers()).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "Show all 5" }));
  expect(covers()).toHaveLength(5);
  fireEvent.click(covers().find(cover => /^Harbor/.test(cover.textContent!))!);
  const shown = within(screen.getByRole("region", { name: "Harbor" }));
  expect(shown.getByText("Boats.")).toBeTruthy();
  expect(shown.getByRole("button", { name: /Ticket 2/ }).textContent).toContain("Blocked");
  fireEvent.click(shown.getByRole("button", { name: "Pin Harbor" }));
  expect(shown.getByRole("button", { name: "Pin Harbor", pressed: true })).toBeTruthy();
  fireEvent.click(shown.getByRole("button", { name: /Go to project/ }));
  expect(open).toHaveBeenCalledWith("p1", expect.anything());
  fireEvent.click(within(shown.getByRole("heading", { level: 1 })).getByRole("button", { name: "Harbor" }));
  fireEvent.click(within(await screen.findByRole("dialog", { name: "Choose a project" })).getByRole("button", { name: /^Lantern/ }));
  fireEvent.click(within(screen.getByRole("region", { name: "Lantern" })).getByRole("button", { name: "Today" }));
  expect(screen.getByRole("heading", { level: 1, name: "Nothing needs you" })).toBeTruthy();
});

it.each(DRAWN)("counts what needs the person the same in a theme's own page, and draws it itself when the theme goes (%s)", async (theme) => {
  const alert = { key: "a", kind: "unreachable", title: "", agent: { name: "Miller", harnessLabel: "" }, sinceMs: 1 } as const, alerts = [alert];
  const stop = registerAgentHealthSource({ getSnapshot: () => alerts, subscribe: () => () => {} });
  try {
    await wearShipped(theme);
    render(page());
    expect(screen.getByRole("heading", { level: 1, name: "One thing needs you" })).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Needs you" })).getByText("Miller does not take messages")).toBeTruthy();
    await wearShipped(null);
    expect(document.querySelector(".projects-today")).not.toBeNull();
  } finally { stop(); }
});

it("shows three of many projects in a theme's own page, then all of them in a list of its own with a search", async () => {
  const long = "A harbour with a very long name beside the old sea";
  await wearShipped("obsidian-starlight");
  render(page({ projects: Array.from({ length: 40 }, (_, n) => project(`n${n}`, n === 39 ? long : `Project ${n}`)) }));
  const covers = () => document.querySelectorAll(".sl-covers > button");
  expect(covers()).toHaveLength(3);
  // They are read a few at a time.
  fireEvent.click(await screen.findByRole("button", { name: "Show all 40" }));
  expect(covers()).toHaveLength(40);
  fireEvent.change(screen.getByRole("searchbox", { name: "Find among 40" }), { target: { value: "old sea" } });
  expect(covers()).toHaveLength(1);
  expect(covers()[0].getAttribute("title")).toBe(long);
  fireEvent.change(screen.getByRole("searchbox", { name: "Find among 40" }), { target: { value: "nowhere" } });
  expect(screen.getByText("Nothing fits “nowhere”.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
  expect(covers()).toHaveLength(3);
});
