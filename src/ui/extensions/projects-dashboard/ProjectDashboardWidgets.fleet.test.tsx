// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProjectFleetLinkMember, ProjectFleetSessionMember } from "./projectFleet";

const { fleet, openProjectProfile } = vi.hoisted(() => ({
  fleet: {
    members: [] as Array<ProjectFleetLinkMember | ProjectFleetSessionMember>,
    runningCount: 0,
    idleCount: 0,
    linkedCount: 0,
    loading: false,
    openLink: vi.fn(),
  },
  openProjectProfile: vi.fn(),
}));

vi.mock("./useProjectFleet", () => ({ useProjectFleet: () => fleet }));
vi.mock("./useFleetActivity", () => ({ useFleetActivity: () => ({ buckets: [], loading: false }) }));
vi.mock("./useBusActivity", () => ({ useBusActivity: () => ({ items: [], visibleCount: 0, loading: false }) }));
vi.mock("@/ui/extensions/host", () => ({
  useProjectProfileNavigation: () => ({ openProjectProfile }),
}));

import { registerProjectDashboardWidgets } from "./ProjectDashboardWidgets";

afterEach(cleanup);

function fleetWidget() {
  const widgets: Array<{ id: string; Render: React.ComponentType<Record<string, unknown>> }> = [];
  registerProjectDashboardWidgets({
    dashboardWidgets: { register: (widget: (typeof widgets)[number]) => widgets.push(widget) },
  } as never);
  return widgets.find((widget) => widget.id === "fleet")!.Render;
}

it("renders the provider detail when present", () => {
  fleet.members = [
    {
      kind: "link", id: "link:x:nexus:l2", linkId: "l2", extensionId: "lens.nexus", integrationId: "nexus",
      label: "bo", kindLabel: "Nexus agent", providerTitle: "Nexus", state: "offline", statusLabel: "offline",
      detail: "codex", live: true, openable: true,
    },
  ];
  fleet.linkedCount = 1;
  const Fleet = fleetWidget();
  render(<Fleet detail={null} projects={[]} scope={{ kind: "project", projectId: "p1" }} session={{ available: false }} />);
  expect(screen.getByText("codex")).toBeTruthy();
  expect(screen.getByText("offline")).toBeTruthy();
  expect(screen.queryByText("Nexus agent")).toBeNull();
});

it("renders linked members with their own state and opens them only through openLink", () => {
  const linkMember: ProjectFleetLinkMember = {
    kind: "link",
    id: "link:lens.nexus:nexus:l1",
    linkId: "l1",
    extensionId: "lens.nexus",
    integrationId: "nexus",
    label: "alpha",
    kindLabel: "Nexus agent",
    providerTitle: "Nexus",
    state: "online",
    statusLabel: "online",
    detail: null,
    live: true,
    openable: true,
  };
  fleet.members = [linkMember];
  fleet.runningCount = 0;
  fleet.idleCount = 0;
  fleet.linkedCount = 1;
  const Fleet = fleetWidget();
  render(
    <Fleet
      detail={null}
      projects={[]}
      scope={{ kind: "project", projectId: "p1" }}
      session={{ available: false }}
    />,
  );
  expect(screen.getByText("0 running · 0 idle · 1 linked")).toBeTruthy();
  // The declared label stands in when the provider gives no detail; online shows no word.
  expect(screen.getByText("Nexus agent")).toBeTruthy();
  expect(screen.queryByText("online")).toBeNull();
  fireEvent.click(screen.getByTitle("Open in Nexus"));
  expect(fleet.openLink).toHaveBeenCalledWith(linkMember);
  expect(openProjectProfile).not.toHaveBeenCalled();
});

it("draws the same detail mark as the rail, through the shared renderer", async () => {
  const linkMember: ProjectFleetLinkMember = {
    kind: "link", id: "link:x:nexus:l3", linkId: "l3", extensionId: "lens.nexus", integrationId: "nexus",
    label: "cy", kindLabel: "Nexus agent", providerTitle: "Nexus", state: "offline", statusLabel: "offline",
    detail: "codex", live: true, openable: true,
    detailMark: { id: "codex", label: "Codex, offline", tooltip: "Offline", emphasis: "muted" },
  };
  fleet.members = [linkMember];
  fleet.linkedCount = 1;
  const Fleet = fleetWidget();
  render(<Fleet detail={null} projects={[]} scope={{ kind: "project", projectId: "p1" }} session={{ available: false }} />);
  const row = screen.getByTitle("Open in Nexus");
  // Exactly ONE accessible state (the row's), while the word stays visible.
  expect(row.getAttribute("aria-label")).toBe("cy, codex, offline");
  expect(screen.getByRole("button", { name: "cy, codex, offline" })).toBe(row);
  // The mark replaces the detail text; the non-online word stays.
  expect(screen.queryByText("codex")).toBeNull();
  expect(screen.getByText("offline")).toBeTruthy();
  const mark = screen.getByRole("img", { name: "Codex, offline" });
  expect(mark.getAttribute("data-presentation-mark")).toBe("codex");
  expect(mark.getAttribute("data-emphasis")).toBe("muted");
  expect(mark.hasAttribute("tabindex")).toBe(false);
  expect(row.querySelectorAll("button")).toHaveLength(0);
  fireEvent.click(mark);
  expect(fleet.openLink).toHaveBeenCalledWith(linkMember);
  act(() => row.focus());
  expect((await screen.findByRole("tooltip")).textContent).toBe("Offline");
});

it("renders a subtle compacting badge on online compacting fleet rows without hiding detail", () => {
  fleet.members = [
    {
      kind: "link",
      id: "link:x:nexus:l4",
      linkId: "l4",
      extensionId: "lens.nexus",
      integrationId: "nexus",
      label: "prism",
      kindLabel: "Nexus agent",
      providerTitle: "Nexus",
      state: "online",
      statusLabel: "online",
      detail: "claude",
      compacting: { trigger: "manual", waitingCount: 1 },
      live: true,
      openable: true,
    },
  ];
  fleet.linkedCount = 1;
  const Fleet = fleetWidget();
  render(<Fleet detail={null} projects={[]} scope={{ kind: "project", projectId: "p1" }} session={{ available: false }} />);
  const badge = screen.getByTestId("projects-fleet-compacting");
  expect(badge.getAttribute("title")).toBe("Compacting context · manual · 1 waiting");
  expect(screen.getByText("claude")).toBeTruthy();
});
