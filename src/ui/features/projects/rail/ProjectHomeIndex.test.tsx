// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectMeta } from "@/ports";
import { usePublishProjectsHomeCounts } from "@/ui/extensions/projects-dashboard/projectsHomeCounts";
import type { ProjectsHomeFleet } from "@/ui/extensions/projects-dashboard/ProjectsHomeFleet";
import { usePublishProjectsRoom, type ProjectsRoomList } from "@/ui/extensions/projects-dashboard/projectsRoomStore";
import { ProjectHomeIndex, ProjectsCenterList } from "./ProjectHomeIndex";

const { agentsChannelsMock, standaloneFleetMock } = vi.hoisted(() => ({
  agentsChannelsMock: {
    value: { ready: false, header: null as unknown, body: null as unknown },
  },
  standaloneFleetMock: {
    impl: null as ((projectId: string) => ProjectsHomeFleet) | null,
  },
}));
vi.mock("@/ui/extensions/projects-dashboard/ProjectsHomeFleet", async importOriginal => ({
  ...(await importOriginal<typeof import("@/ui/extensions/projects-dashboard/ProjectsHomeFleet")>()),
  useProjectsHomeFleet: (projectId: string) => {
    if (standaloneFleetMock.impl) return standaloneFleetMock.impl(projectId);
    throw Error("The rail started a duplicate read");
  },
}));
vi.mock("@/ui/extensions/projects-dashboard/ProjectRailAgentsChannels", () => ({
  useProjectRailAgentsChannels: () => agentsChannelsMock.value,
}));
afterEach(() => {
  agentsChannelsMock.value = { ready: false, header: null, body: null };
  standaloneFleetMock.impl = null;
  cleanup();
});
const quiet = { id: "quiet", name: "Quiet", status: "active" } as ProjectMeta;
const busy = { ...quiet, id: "busy", name: "Busy" };
const groups = [quiet, busy, { ...quiet, id: "archive", name: "Hidden", status: "archived" }].map(project => ({ project }));
const open = vi.fn();
const agent = { kind: "link", id: "member", linkId: "link", label: "Ace", openable: true, state: "online" } as ProjectsHomeFleet["members"][number];
const inactive = { ...agent, id: "down", linkId: "prior", label: "Bot", state: "offline" as const };
const fleet: ProjectsHomeFleet = { members: [agent, inactive], links: [], manager: agent, working: 2, loaded: true, isCurrent: () => true, open, refreshLinks() {} };
const elsewhere = { ...fleet, manager: null, members: [], working: 0 };
const here = new Map([["busy", fleet], ["quiet", elsewhere]]);
const other = new Map([["quiet", fleet], ["busy", elsewhere]]);
const counts = { busy: 5, quiet: 0 };
const otherCounts = { busy: 0, quiet: 8 };
function Pages() {
  usePublishProjectsHomeCounts("main-home", counts, here);
  usePublishProjectsHomeCounts("other-home", otherCounts, other);
  return null;
}

it("uses the main pane's projected counts and Fleet, with working projects first and inactive agents folded", () => {
  const go = vi.fn();
  const show = (paneId: string) => <><Pages /><ProjectHomeIndex homePaneId={paneId} groups={groups} error={null} onCreateProject={() => {}} onOpenProjectDashboard={go} /></>;
  const view = render(show("main-home"));
  const names = () => screen.getAllByRole("button", { name: /^(Quiet|Busy)$/ }).map(button => button.getAttribute("aria-label"));
  expect(names()).toEqual(["Busy", "Quiet"]);
  expect(screen.queryByText("Hidden")).toBeNull();
  expect(within(screen.getByRole("button", { name: "Projects Center" })).getByText("5")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Chat with Ace, project manager of Busy" }));
  expect(open).toHaveBeenCalledWith(agent);
  expect(screen.queryByRole("group", { name: "Busy Fleet" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Busy" }));
  const group = within(screen.getByRole("group", { name: "Busy Fleet" }));
  expect(group.queryByRole("button", { name: "Bot" })).toBeNull();
  fireEvent.click(group.getByRole("button", { name: "1 inactive" }));
  fireEvent.click(group.getByRole("button", { name: "Bot" }));
  expect(open).toHaveBeenLastCalledWith(inactive);
  expect(go).not.toHaveBeenCalled();
  view.rerender(show("other-home"));
  expect(names()).toEqual(["Quiet", "Busy"]);
  expect(screen.getByRole("button", { name: "Chat with Ace, project manager of Quiet" })).toBeTruthy();
  view.rerender(show("unpublished"));
  expect(screen.queryByRole("button", { name: /Chat with Ace/ })).toBeNull();
});

it("carries shared theme targets on rail search, counts, manager and project row", () => {
  render(<><Pages /><ProjectHomeIndex homePaneId="main-home" groups={groups} error={null}
    onCreateProject={() => {}} onOpenProjectDashboard={() => {}} /></>);
  expect(screen.getByRole("searchbox").classList.contains("lens-input")).toBe(true);
  expect(screen.getByRole("button", { name: "Busy" }).closest(".lens-row")).toBeTruthy();
  expect(screen.getAllByLabelText("5 need you").every(node => node.classList.contains("lens-chip"))).toBe(true);
  expect(screen.getByRole("button", { name: /Chat with Ace/ }).classList.contains("lens-icon-button")).toBe(true);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "no match" } });
  expect(screen.getByText("No projects match.").closest(".lens-empty-state")).toBeTruthy();
});

it("keeps the ready agents/channels provider mounted on Projects Home when a project has zero links", () => {
  agentsChannelsMock.value = {
    ready: true,
    header: null,
    body: (
      <div data-testid="empty-project-channels-widget">
        <h3>Channels</h3>
        <button type="button" aria-label="New channel">+</button>
      </div>
    ),
  };
  render(
    <>
      <Pages />
      <ProjectHomeIndex
        homePaneId="main-home"
        groups={groups}
        error={null}
        onCreateProject={() => {}}
        onOpenProjectDashboard={() => {}}
      />
    </>,
  );
  // Expand Quiet, which has 0 fleet links and 0 members.
  fireEvent.click(screen.getByRole("button", { name: "Quiet" }));
  const group = within(screen.getByRole("group", { name: "Quiet Fleet" }));
  expect(group.getByTestId("empty-project-channels-widget")).toBeTruthy();
  expect(group.getByRole("button", { name: "New channel" })).toBeTruthy();
  expect(group.queryByText("No agents or channels linked.")).toBeNull();
});

it("loads the project fleet directly when another page stands in the middle", () => {
  const standaloneOpen = vi.fn();
  const standaloneFleet: ProjectsHomeFleet = {
    members: [agent],
    links: [],
    manager: agent,
    working: 1,
    loaded: true,
    isCurrent: () => true,
    open: standaloneOpen,
    refreshLinks() {},
  };
  standaloneFleetMock.impl = () => standaloneFleet;

  render(
    <ProjectHomeIndex
      homePaneId={null}
      groups={groups}
      error={null}
      onCreateProject={() => {}}
      onOpenProjectDashboard={() => {}}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Busy" }));
  const group = within(screen.getByRole("group", { name: "Busy Fleet" }));
  expect(group.queryByText("Loading Fleet…")).toBeNull();
  fireEvent.click(group.getByRole("button", { name: /Ace/ }));
  expect(standaloneOpen).toHaveBeenCalledWith(agent);
});

it("says Could not load Fleet when loading fails while another page stands in the middle", () => {
  standaloneFleetMock.impl = () => ({
    members: [],
    links: [],
    manager: null,
    working: null,
    loaded: false,
    failed: true,
    isCurrent: () => false,
    open() {},
    refreshLinks() {},
  });

  render(
    <ProjectHomeIndex
      homePaneId={null}
      groups={groups}
      error={null}
      onCreateProject={() => {}}
      onOpenProjectDashboard={() => {}}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Busy" }));
  const group = within(screen.getByRole("group", { name: "Busy Fleet" }));
  expect(group.queryByText("Loading Fleet…")).toBeNull();
  expect(group.getByRole("alert").textContent).toBe("Could not load Fleet.");
});

it("loads the project fleet in ProjectsCenterList when no dashboard fleet is published for it", () => {
  const standaloneOpen = vi.fn();
  const agent = {
    id: "agent:s_2",
    linkId: "link-2",
    label: "Scout",
    role: "member",
    state: "online",
    activity: "idle",
    statusLabel: "Idle",
    openable: true,
  } as unknown as ProjectsHomeFleet["members"][number];
  standaloneFleetMock.impl = () => ({
    members: [agent],
    links: [],
    manager: agent,
    working: 0,
    loaded: true,
    isCurrent: () => true,
    open: standaloneOpen,
    refreshLinks() {},
  });

  const room: ProjectsRoomList = {
    drawn() {},
    search: { query: "", set() {}, keys() {}, refresh() {}, refreshing: false },
    filter: { value: "all", choose() {}, labels: { all: "All" }, all: "all", totals: { all: 1 }, clear() {} },
    sort: { value: "active", choose() {}, labels: { active: "Active" } },
    any: true,
    shown: [{ project: busy, working: 0, needs: 0, blocked: 0, review: 0, manager: null }],
    archived: [],
    loading: false,
    page: null,
    choose() {},
    restore() {},
    sentence: "",
    matters: 0,
    status: null,
    now: 0,
  };
  function RoomHost() {
    usePublishProjectsRoom("deco-home", room);
    return null;
  }

  render(
    <>
      <RoomHost />
      <ProjectsCenterList paneId="deco-home" onOpen={() => {}} />
    </>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Show the agents of Busy" }));
  const group = within(screen.getByRole("group", { name: "Busy Fleet" }));
  expect(group.queryByText("Loading Fleet…")).toBeNull();
  fireEvent.click(group.getByRole("button", { name: /Scout/ }));
  expect(standaloneOpen).toHaveBeenCalledWith(agent);
});
