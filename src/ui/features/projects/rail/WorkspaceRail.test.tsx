// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useState, type ComponentProps, type ReactNode } from "react";
import { Settings } from "lucide-react";
import type { LayoutPort } from "@/ports";
import { useWorkspaceSectionCount, useWorkspaceSectionSearch } from "@/plugin/workspaceSectionDoor";
import { WholeScreenOwnerContext, WholeScreenSlotsProvider, WindowList } from "@/ui/workbench/wholeScreen";
import { WorkspaceRail, type WorkspaceProjects } from "./WorkspaceRail";
import type { PluginBlockEntry } from "./PluginBlock";

const openSearch = vi.fn();

vi.mock("@/plugin/workspaceTicketsDoor", () => ({
  WorkspaceTicketsSlot: () => null,
}));
vi.mock("@/stores/extensions", () => ({
  getExtensionSurface: (_: string, id: string) => ({
    surface: { railBehavior: id },
  }),
}));
const focusSurface = vi.fn();
const closeSurface = vi.fn();
const openProject = vi.fn();

/** A stand-in for the Nexus section: one row per name, marked when it is open in main. */
function CompactSection({
  section,
  active,
}: {
  section: string;
  active?: Record<string, string>;
}) {
  const names = section === "agents" ? ["alpha", "beta"] : ["design"];
  useWorkspaceSectionCount(names.length);
  useWorkspaceSectionSearch(section === "agents" ? "Search agents" : null, openSearch);
  return (
    <>
      {names.map((name) => (
        <button
          key={name}
          aria-current={active?.activeTarget === name ? "page" : undefined}
        >
          {name}
        </button>
      ))}
    </>
  );
}

const surfaces = {
  a: {
    extensionId: "test",
    extensionSurfaceId: "available",
    title: "First",
  },
  b: {
    extensionId: "test",
    extensionSurfaceId: "follow",
    title: "Second",
  },
  c: { title: "Third" },
  d: { title: "Fourth" },
  e: { title: "Fifth" },
  doc: { kind: "files", title: "File" },
  alpha: {
    kind: "extension",
    extensionId: "lens.nexus",
    extensionSurfaceId: "nexus-conversation",
    title: "alpha",
    params: { mode: "session", target: "alpha", agentId: "a1", sessionId: "s1" },
  },
  beta: {
    kind: "extension",
    extensionId: "lens.nexus",
    extensionSurfaceId: "nexus-conversation",
    title: "beta",
    params: { mode: "session", target: "beta", agentId: "b1", sessionId: "s2" },
  },
};

function Fixture({
  current,
  focused = current,
  drawer,
  sections = false,
  projects,
}: {
  current: string;
  focused?: string;
  drawer?: ComponentProps<typeof WorkspaceRail>["drawer"];
  sections?: boolean;
  projects?: WorkspaceProjects;
}) {
  const [manual, select] = useState("workspace");
  const layout = {
    focusSurface,
    closeSurface,
    state: {
      activeSurfaceId: focused,
      surfaces,
      regions: {
        main: {
          // A split with tabs on both sides: the rail must never close any of them.
          tree: {
            type: "split",
            direction: "row",
            children: [
              { type: "leaf", surfaceId: "a", tabSurfaceIds: ["a", "b", "alpha"] },
              { type: "leaf", surfaceId: "c", tabSurfaceIds: ["c", "d", "e", "beta"] },
            ],
          },
          activeSurfaceId: current,
        },
      },
    },
  } as unknown as LayoutPort;
  return (
    <WholeScreenSlotsProvider>
      <WorkspaceRail
        layout={layout}
        head={drawer ? undefined : { search: () => {}, toggle: () => {} }}
        drawer={drawer}
        plugins={
          new Map([
            ["test", { label: "Test", content: "Test tools" }],
            ["other", { label: "Other", content: "Other tools" }],
          ])
        }
        compact={
          sections
            ? (section, active) => <CompactSection section={section} active={active} />
            : undefined
        }
        projects={projects}
        manual={manual}
        select={select}
        board={false}
        finish={() => {}}
        launcher={<button>Launch something</button>}
        footer={null}
        bottomAction={drawer ? undefined : <button>Settings</button>}
      />
      <WholeScreenOwnerContext.Provider value={{ surfaceId: "doc", wholeScreen: false, ownsLeftRail: true, ownsRightDrawer: false }}>
        <WindowList kind="files" label="Files">
          <button>File tree</button>
        </WindowList>
      </WholeScreenOwnerContext.Provider>
    </WholeScreenSlotsProvider>
  );
}
afterEach(() => {
  cleanup();
  localStorage.clear();
  focusSurface.mockClear();
  closeSurface.mockClear();
  openProject.mockClear();
});
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const projectList = (activeId: string | null = null): WorkspaceProjects => ({
  items: [
    { id: "p1", name: "Egregore Lens" },
    { id: "p2", name: "Field notes" },
  ],
  activeId,
  open: openProject,
});
const sectionOrder = () =>
  Array.from(document.querySelectorAll(".lens-ws-section")).map((section) =>
    section.getAttribute("data-section"),
  );

it("uses Main only and returns to the manual selection when leaving a companion", () => {
  const view = render(<Fixture current="a" focused="doc" />);
  click("Other");
  view.rerender(<Fixture current="b" />);
  expect(screen.getByText("Test tools")).toBeTruthy();
  view.rerender(<Fixture current="doc" />);
  expect(screen.getByText("File tree")).toBeTruthy();
  click("Files");
  view.rerender(<Fixture current="a" />);
  expect(screen.getByText("Other tools")).toBeTruthy();
  expect(screen.queryByText("File tree")).toBeNull();
});

it("keeps manual overrides across side focus and saves per-surface follow preferences", () => {
  const view = render(<Fixture current="b" sections />);
  click("Other");
  view.rerender(<Fixture current="b" focused="a" sections />);
  expect(screen.getByText("Other tools")).toBeTruthy();
  click("More tabs");
  click("Automatically follow Test");
  view.unmount();
  render(<Fixture current="b" sections />);
  expect(screen.getByRole("region", { name: "Agents" })).toBeTruthy();
});

it("drops Open tabs without closing or refocusing any pane, and keeps the launcher off Workspace", () => {
  const view = render(<Fixture current="alpha" sections projects={projectList()} />);
  expect(screen.queryByText("Open tabs")).toBeNull();
  expect(screen.queryByRole("button", { name: "Open a tab" })).toBeNull();
  for (const title of ["First", "Second", "Third", "Fourth", "Fifth"])
    expect(screen.queryByText(title)).toBeNull();
  expect(sectionOrder()).toEqual(["agents", "channels", "projects"]);
  // Switching tabs, including across the split, only re-renders the rail.
  for (const current of ["beta", "c", "a", "alpha"])
    view.rerender(<Fixture current={current} sections projects={projectList()} />);
  expect(closeSurface).not.toHaveBeenCalled();
  expect(focusSurface).not.toHaveBeenCalled();
  // Other rail tabs keep their launcher, so nothing the old section offered is lost.
  click("Other");
  click("Open a tab");
  expect(screen.getByRole("button", { name: "Launch something" })).toBeTruthy();
});

it("moves the selected row with the active pane", () => {
  const view = render(<Fixture current="alpha" sections projects={projectList("p1")} />);
  const agents = () => within(screen.getByRole("region", { name: "Agents" }));
  expect(agents().getByRole("button", { name: "alpha" }).getAttribute("aria-current")).toBe("page");
  expect(agents().getByRole("button", { name: "beta" }).getAttribute("aria-current")).toBeNull();
  view.rerender(<Fixture current="beta" sections projects={projectList("p1")} />);
  expect(agents().getByRole("button", { name: "alpha" }).getAttribute("aria-current")).toBeNull();
  expect(agents().getByRole("button", { name: "beta" }).getAttribute("aria-current")).toBe("page");
  view.rerender(<Fixture current="c" sections projects={projectList("p2")} />);
  expect(screen.queryAllByRole("button", { current: "page" }).map((b) => b.textContent)).toEqual([
    "Field notes",
  ]);
  click("Egregore Lens");
  expect(openProject).toHaveBeenCalledWith("p1");
});

it("shows each section's count in its heading, open or closed", () => {
  render(<Fixture current="a" sections projects={projectList()} />);
  const projects = screen.getByRole("region", { name: "Projects" });
  expect(within(screen.getByRole("region", { name: "Agents" })).getByLabelText("2 Agents").textContent).toBe("2");
  expect(within(projects).getByLabelText("2 Projects")).toBeTruthy();
  // Collapsing keeps the count visible.
  fireEvent.click(within(projects).getByRole("button", { name: "Projects" }));
  expect(within(projects).getByLabelText("2 Projects")).toBeTruthy();
  expect(within(projects).queryByRole("button", { name: "Field notes" })).toBeNull();
});

it("offers a section's search in its heading, and opens a closed section for it", () => {
  render(<Fixture current="a" sections projects={projectList()} />);
  const agents = within(screen.getByRole("region", { name: "Agents" }));
  fireEvent.click(agents.getByRole("button", { name: "Agents" }));
  expect(agents.queryByRole("button", { name: "alpha" })).toBeNull();
  fireEvent.click(agents.getByRole("button", { name: "Search agents" }));
  expect(openSearch).toHaveBeenCalledTimes(1);
  expect(agents.getByRole("button", { name: "alpha" })).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "Channels" })).queryByRole("button", { name: /Search/ })).toBeNull();
});

it("puts Edit beside Settings as a named pencil with a tooltip, and Edit save and cancel work", () => {
  const view = render(<Fixture current="a" sections projects={projectList()} />);
  const footer = document.querySelector(".lens-ws-utilities") as HTMLElement;
  const edit = within(footer).getByRole("button", { name: "Edit workspace" });
  expect(within(footer).getByRole("button", { name: "Settings" })).toBeTruthy();
  expect(edit.getAttribute("title")).toBe("Edit workspace");
  expect(edit.querySelector("svg.lucide-pencil")).toBeTruthy();
  expect(edit.textContent).toBe("");
  expect(document.querySelector(".lens-ws-title [aria-label='Edit workspace']")).toBeNull();
  edit.focus();
  expect(document.activeElement).toBe(edit);
  fireEvent.click(edit);
  // Focus stays on the toggle, now Done.
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Done");
  const editor = within(screen.getByRole("group", { name: "Edit workspace" }));
  fireEvent.click(editor.getByRole("button", { name: "Move Projects up" }));
  fireEvent.click(editor.getByRole("button", { name: "Hide Agents" }));
  // Cancel restores the prior layout.
  click("Cancel");
  expect(sectionOrder()).toEqual(["agents", "channels", "projects"]);
  // Done saves, and the saved layout survives a relaunch.
  click("Edit workspace");
  fireEvent.click(screen.getByRole("button", { name: "Move Projects up" }));
  fireEvent.click(screen.getByRole("button", { name: "Hide Agents" }));
  click("Done");
  expect(sectionOrder()).toEqual(["projects", "channels"]);
  view.unmount();
  render(<Fixture current="a" sections projects={projectList()} />);
  expect(sectionOrder()).toEqual(["projects", "channels"]);
  click("Edit workspace");
  fireEvent.click(screen.getByRole("button", { name: "Add Agents" }));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(sectionOrder()).toEqual(["projects", "channels"]);
});

it("loads a saved layout that still names Open tabs, keeping the rest of it", () => {
  localStorage.setItem(
    "lens.workspace-rail.v1",
    JSON.stringify({
      tabs: { visible: ["workspace", "other", "test"], hidden: [] },
      sections: { visible: ["open", "channels", "agents"], hidden: ["projects"] },
    }),
  );
  render(<Fixture current="a" sections projects={projectList()} />);
  expect(screen.queryByText("Open tabs")).toBeNull();
  expect(sectionOrder()).toEqual(["channels", "agents"]);
  const dock = within(screen.getByRole("toolbar", { name: "Rail tabs" }));
  expect(dock.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
    "Workspace",
    "Other",
    "Test",
    "More tabs",
  ]);
  // Saving again drops the retired id.
  click("Edit workspace");
  click("Done");
  const saved = JSON.parse(localStorage.getItem("lens.workspace-rail.v1") ?? "{}");
  expect(saved.sections.visible).not.toContain("open");
  expect(saved.sections.hidden).not.toContain("open");
});

it("does not offer a section whose plugin is missing and never fills it with sample rows", () => {
  render(<Fixture current="a" projects={projectList()} />);
  expect(sectionOrder()).toEqual(["projects"]);
  expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();
  click("Edit workspace");
  const editor = within(screen.getByRole("group", { name: "Edit workspace" }));
  expect(editor.queryByText("Agents")).toBeNull();
  expect(editor.queryByText("Channels")).toBeNull();
});

it("keeps the phone drawer header and puts Edit there on Workspace", () => {
  const does = { close: vi.fn(), search: vi.fn(), chats: vi.fn(), createProject: vi.fn(), settings: vi.fn() };
  const { settings, ...rest } = does;
  render(<Fixture current="e" drawer={{ ...rest, places: [{ name: "Settings", Icon: Settings, open: settings }] }} sections projects={projectList()} />);
  expect(screen.queryByText("Lens")).toBeNull();
  expect(screen.queryByText("More")).toBeNull();
  expect(screen.getByText("Workspace")).toBeTruthy();
  expect(screen.queryByText("Open tabs")).toBeNull();
  const edit = screen.getByRole("button", { name: "Edit workspace" });
  expect(edit.getAttribute("title")).toBe("Edit workspace");
  click("Search");
  click("Settings");
  click("New project");
  click("Back to chats");
  click("Close Workspace drawer");
  for (const action of Object.values(does))
    expect(action).toHaveBeenCalledOnce();
});

const offered = (Render: () => ReactNode) =>
  [{
    extension: { id: "acme.weather", name: "Weather" },
    rail: { id: "today", label: "Today", placement: "workspace", surfaceId: "weather", Render },
  }] as unknown as PluginBlockEntry[];
const blockRail = (blocks?: PluginBlockEntry[]) => (
  <WorkspaceRail
    layout={{ focusSurface, closeSurface, state: { surfaces: {}, regions: { main: { tree: null, activeSurfaceId: null } } } } as unknown as LayoutPort}
    plugins={new Map()}
    blocks={blocks}
    compact={(section) => <div>{section}</div>}
    manual="workspace"
    select={() => {}}
    board={false}
    finish={() => {}}
    launcher={null}
    footer={null}
    bottomAction={<button>Settings</button>}
  />
);
const addToday = () => {
  click("Edit workspace");
  fireEvent.click(within(screen.getByRole("group", { name: "Edit workspace" })).getByRole("button", { name: /Today/ }));
  click("Done");
};

it("offers a plugin's block without adding it, and keeps its place while the plugin is away", () => {
  const view = render(blockRail(offered(() => <p>Sunny</p>)));
  expect(sectionOrder()).not.toContain("acme.weather/today");
  addToday();
  expect(sectionOrder()).toContain("acme.weather/today");
  expect(screen.getByText("Sunny")).toBeTruthy();
  view.rerender(blockRail());
  expect(sectionOrder()).not.toContain("acme.weather/today");
  view.rerender(blockRail(offered(() => <p>Sunny</p>)));
  expect(screen.getByText("Sunny")).toBeTruthy();
});

it("keeps the rail when a plugin's block breaks, and can try it again", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  let broken = true;
  render(blockRail(offered(() => {
    if (broken) throw new Error("no weather");
    return <p>Sunny</p>;
  })));
  addToday();
  expect(screen.getByRole("alert").textContent).toContain("Today stopped.");
  expect(sectionOrder()).toContain("agents");
  broken = false;
  click("Try again");
  expect(screen.getByText("Sunny")).toBeTruthy();
});

it("keeps an absent plugin's place when the other sections are moved meanwhile", () => {
  const sunny = offered(() => <p>Sunny</p>);
  const view = render(blockRail(sunny));
  addToday();
  const editor = () => within(screen.getByRole("group", { name: "Edit workspace" }));
  click("Edit workspace");
  fireEvent.click(editor().getByRole("button", { name: "Move Today up" }));
  click("Done");
  const place = sectionOrder().indexOf("acme.weather/today");
  view.rerender(blockRail());
  const before = sectionOrder();
  click("Edit workspace");
  fireEvent.click(editor().getAllByRole("button", { name: /^Move .* down$/ })[0]);
  click("Done");
  expect(sectionOrder()).toEqual([before[1], before[0], ...before.slice(2)]);
  view.rerender(blockRail(sunny));
  expect(sectionOrder().indexOf("acme.weather/today")).toBe(place);
});

it("shows the open Projects Center's own list instead of the names", () => {
  const projects = { items: [{ id: "one", name: "One" }], activeId: null, open: openProject, list: <p>The list of the page</p> };
  render(<Fixture current="a" sections projects={projects} />);
  expect(screen.getByText("The list of the page")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "One" })).toBeNull();
});
