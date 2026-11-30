// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectMeta } from "@/ports";
import { usePublishProjectsHomeCounts } from "@/ui/extensions/projects-dashboard/projectsHomeCounts";
import type { ProjectsHomeFleet } from "@/ui/extensions/projects-dashboard/ProjectsHomeFleet";
import { ProjectHomeIndex } from "./ProjectHomeIndex";

const { agentsChannelsMock } = vi.hoisted(() => ({
  agentsChannelsMock: {
    value: { ready: false, header: null as unknown, body: null as unknown },
  },
}));
vi.mock("@/ui/extensions/projects-dashboard/ProjectsHomeFleet", async importOriginal => ({
  ...(await importOriginal<typeof import("@/ui/extensions/projects-dashboard/ProjectsHomeFleet")>()),
  useProjectsHomeFleet: () => { throw Error("The rail started a duplicate read"); },
}));
vi.mock("@/ui/extensions/projects-dashboard/ProjectRailAgentsChannels", () => ({
  useProjectRailAgentsChannels: () => agentsChannelsMock.value,
}));
afterEach(() => {
  agentsChannelsMock.value = { ready: false, header: null, body: null };
  cleanup();
});
const quiet = { id: "quiet", name: "Quiet", status: "active" } as ProjectMeta;
const busy = { ...quiet, id: "busy", name: "Busy" };
const groups = [quiet, busy, { ...quiet, id: "archive", name: "Hidden", status: "archived" }].map(project => ({ project }));
const open = vi.fn();
const agent = { kind: "link", id: "member", linkId: "link", label: "Alpha", openable: true, state: "online" } as ProjectsHomeFleet["members"][number];
const inactive = { ...agent, id: "down", linkId: "prior", label: "Bravo", state: "offline" as const };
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
  fireEvent.click(screen.getByRole("button", { name: "Chat with Alpha, project manager of Busy" }));
  expect(open).toHaveBeenCalledWith(agent);
  expect(screen.queryByRole("group", { name: "Busy Fleet" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Busy" }));
  const group = within(screen.getByRole("group", { name: "Busy Fleet" }));
  expect(group.queryByRole("button", { name: "Bravo" })).toBeNull();
  fireEvent.click(group.getByRole("button", { name: "1 inactive" }));
  fireEvent.click(group.getByRole("button", { name: "Bravo" }));
  expect(open).toHaveBeenLastCalledWith(inactive);
  expect(go).not.toHaveBeenCalled();
  view.rerender(show("other-home"));
  expect(names()).toEqual(["Quiet", "Busy"]);
  expect(screen.getByRole("button", { name: "Chat with Alpha, project manager of Quiet" })).toBeTruthy();
  view.rerender(show("unpublished"));
  expect(screen.queryByRole("button", { name: /Chat with Ada/ })).toBeNull();
});

it("carries shared theme targets on rail search, counts, manager and project row", () => {
  render(<><Pages /><ProjectHomeIndex homePaneId="main-home" groups={groups} error={null}
    onCreateProject={() => {}} onOpenProjectDashboard={() => {}} /></>);
  expect(screen.getByRole("searchbox").classList.contains("lens-input")).toBe(true);
  expect(screen.getByRole("button", { name: "Busy" }).closest(".lens-row")).toBeTruthy();
  expect(screen.getAllByLabelText("5 need you").every(node => node.classList.contains("lens-chip"))).toBe(true);
  expect(screen.getByRole("button", { name: /Chat with Ada/ }).classList.contains("lens-icon-button")).toBe(true);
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
