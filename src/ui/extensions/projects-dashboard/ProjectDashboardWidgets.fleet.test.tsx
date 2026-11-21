// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
    label: "ada",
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
