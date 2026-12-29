// @vitest-environment jsdom
// The project-scoped rail's Fleet section: native running sessions behave as
// before, provider-linked members render beside them, never count as running
// and open only through the integration seat with their link id.
import { standOnPhone } from "@/testing/phone";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProjectMeta, SessionMeta } from "@/ports";
import type { ProjectFleetLinkMember } from "@/ui/extensions/projects-dashboard/projectFleet";

const { linked, openProjectProfile, agentsChannels } = vi.hoisted(() => ({
  linked: { members: [] as ProjectFleetLinkMember[], open: vi.fn() },
  openProjectProfile: vi.fn(),
  agentsChannels: { ready: false, header: null as unknown, body: null as unknown },
}));

vi.mock("@/ui/extensions/projects-dashboard/ProjectRailAgentsChannels", () => ({
  useProjectRailAgentsChannels: () => agentsChannels,
}));

vi.mock("@/ui/extensions/projects-dashboard/useProjectLinkedFleet", () => ({
  useProjectLinkedFleetAndLinks: () => ({ ...linked, links: [], refreshLinks: () => {} }),
}));
vi.mock("../projectProfileNavigation", () => ({
  useProjectProfileNavigation: () => ({ openProjectProfile }),
}));
vi.mock("./sessionTree", () => ({
  SessionRow: ({ session, onOpen }: { session: SessionMeta; onOpen(): void }) =>
    React.createElement("button", { type: "button", onClick: onOpen }, `session ${session.id}`),
  SessionTreeList: () => null,
}));

import { ProjectsRailSections } from "./ProjectsRailSections";

afterEach(cleanup);
beforeEach(() => {
  // The phone keeps the whole project in its rail; elsewhere only the pages of it stand there.
  standOnPhone();
  Object.assign(agentsChannels, { ready: false, header: null, body: null });
  linked.members = [];
  linked.open.mockReset();
  openProjectProfile.mockReset();
});

const project: ProjectMeta = {
  id: "p1",
  name: "Lens",
  created_at: 0,
  updated_at: 0,
  session_count: 1,
} as ProjectMeta;

function session(id: string, running: boolean): SessionMeta {
  return {
    id,
    title: id,
    provider: "test",
    scaffolds: [],
    created_at: 0,
    updated_at: 0,
    project_id: "p1",
    is_current: false,
    is_running: running,
  } as SessionMeta;
}

function member(overrides: Partial<ProjectFleetLinkMember>): ProjectFleetLinkMember {
  return {
    kind: "link",
    id: `link:lens.nexus:nexus:${overrides.linkId ?? "l1"}`,
    linkId: "l1",
    extensionId: "lens.nexus",
    integrationId: "nexus",
    label: "ace",
    kindLabel: "Nexus agent",
    providerTitle: "Nexus",
    state: "online",
    statusLabel: "online",
    detail: null,
    live: true,
    openable: true,
    ...overrides,
  };
}

function renderRail(runningSessions: SessionMeta[]) {
  const noop = vi.fn();
  const onOpenSession = vi.fn();
  const props = new Proxy(
    {
      activeAncestorIds: new Set<string>(),
      deletingSessionIds: new Set<string>(),
      generatingNameIds: new Set<string>(),
      isPinned: () => false,
      onOpenSession,
      pinnedSessions: [],
      profileGroups: [],
      projectGroups: [],
      projectNameById: new Map<string, string>(),
      projects: [project],
      projectsError: null,
      projectsHomeActive: false,
      projectRailScope: { project, sessions: runningSessions, runningSessions },
      runningSessions,
      sessionSectionSessions: [],
      sessionSectionSummary: null,
      sessionSourceById: new Map(),
      sessionTree: [],
      sessionsError: null,
      sessionsLoading: false,
      shouldHighlightSession: () => false,
      view: "recent",
    } as Record<string, unknown>,
    { get: (target, key: string) => (key in target ? target[key] : noop) },
  );
  render(<ProjectsRailSections {...(props as unknown as React.ComponentProps<typeof ProjectsRailSections>)} />);
  return { onOpenSession };
}

function fleetSection() {
  const header = screen.getByText("Fleet");
  return header.closest("div")!.parentElement!.parentElement!;
}

it("keeps the empty state when there are no running sessions and no linked agents", () => {
  renderRail([]);
  expect(screen.getByText("No working agents in this project.")).toBeTruthy();
});

it("lists linked agents beside running sessions and counts every row it lists", () => {
  linked.members = [
    member({ linkId: "l1", label: "ace", state: "online", statusLabel: "online" }),
    member({ linkId: "l2", label: "ace", state: "offline", statusLabel: "offline" }),
    member({ linkId: "l3", label: "bo", state: "unavailable", statusLabel: "Nexus unavailable", live: false }),
  ];
  renderRail([session("run-1", true)]);

  expect(screen.queryByText("No working agents in this project.")).toBeNull();
  expect(screen.getByRole("button", { name: "session run-1" })).toBeTruthy();
  const rows = within(screen.getByLabelText("Linked agents")).getAllByRole("button");
  expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
    "ace, Nexus agent, online",
    "ace, Nexus agent, offline",
    "bo, Nexus agent, Nexus unavailable",
  ]);
  expect(rows[2]!.getAttribute("data-live")).toBe("false");
  // The header counts what the section lists (it said 0 beside three agents);
  // the spinner still marks the one running session.
  expect(fleetSection().textContent).toMatch(/Fleet\s*4/);
  expect(fleetSection().querySelector(".lens-rail-running")).not.toBeNull();
});

it("shows the provider detail instead of the declared label, and a state word only when not online", () => {
  linked.members = [
    member({ linkId: "l1", label: "triage", state: "online", statusLabel: "online", detail: "claude" }),
    member({ linkId: "l2", label: "bo", state: "offline", statusLabel: "offline", detail: "codex" }),
    member({ linkId: "l3", label: "cy", state: "unavailable", statusLabel: "Nexus unavailable", live: false }),
  ];
  renderRail([]);
  const rows = within(screen.getByLabelText("Linked agents")).getAllByRole("button");
  // Without a provider mark the harness is a neutral mark with its word on
  // hover, never the word in the row (peer's row read "other").
  expect(rows.map((row) => row.textContent)).toEqual(["triage", "booffline", "cyNexus unavailable"]);
  expect(rows.map((row) => row.querySelector("[data-fleet-neutral-mark]")?.getAttribute("title"))).toEqual([
    "claude", "codex", "Nexus agent",
  ]);
  expect(rows[0]!.getAttribute("aria-label")).toBe("triage, claude, online");
  expect(fleetSection().textContent).toMatch(/Fleet\s*3/);
});

it("shows the project's agents and channels block, with its + and open, in place of the generic rows", () => {
  linked.members = [member({ linkId: "l1", label: "ace" }), member({ linkId: "l2", label: "bo" })];
  Object.assign(agentsChannels, {
    ready: true,
    header: <button type="button">Link agent or channel</button>,
    body: <div data-testid="agents-channels-body">Agents · Channels</div>,
  });
  renderRail([session("run-1", true)]);
  const fleet = fleetSection();
  expect(within(fleet).getByRole("button", { name: "Link agent or channel" })).toBeTruthy();
  expect(within(fleet).getByTestId("agents-channels-body")).toBeTruthy();
  expect(screen.queryByLabelText("Linked agents")).toBeNull();
  expect(screen.getByRole("button", { name: "session run-1" })).toBeTruthy();
  expect(fleet.textContent).toMatch(/Fleet\s*3/);
});

it("shows linked agents instead of the empty state when nothing native is running", () => {
  linked.members = [member({})];
  renderRail([]);
  expect(screen.queryByText("No working agents in this project.")).toBeNull();
  expect(screen.getByRole("button", { name: "ace, Nexus agent, online" })).toBeTruthy();
});

it("opens a linked agent through the integration seat and never the native session controls", () => {
  const target = member({ linkId: "l9" });
  linked.members = [target, member({ linkId: "legacy", label: "old", state: "unresolved", statusLabel: "unresolved", openable: false })];
  const { onOpenSession } = renderRail([session("run-1", true)]);

  fireEvent.click(screen.getByRole("button", { name: "ace, Nexus agent, online" }));
  expect(linked.open).toHaveBeenCalledWith(target);
  expect(openProjectProfile).not.toHaveBeenCalled();
  expect(onOpenSession).not.toHaveBeenCalled();

  const legacy = screen.getByRole("button", { name: "old, Nexus agent, unresolved" }) as HTMLButtonElement;
  expect(legacy.disabled).toBe(true);

  // Native rows are unchanged: they still open the project profile.
  fireEvent.click(screen.getByRole("button", { name: "session run-1" }));
  expect(openProjectProfile).toHaveBeenCalledWith({ projectId: "p1" });
});

// C35 Amendment 1: a host-drawn mark replaces the detail text in the row.
const ONLINE_MARK = { id: "codex", label: "Codex, online", tooltip: "Online", emphasis: "normal" } as const;
const OFFLINE_MARK = { id: "codex", label: "Codex, offline", tooltip: "Offline", emphasis: "muted" } as const;

it("draws the detail mark instead of the detail text, keeping the dot and the non-online word", () => {
  linked.members = [
    member({ linkId: "l1", label: "triage", detail: "codex", detailMark: ONLINE_MARK }),
    member({ linkId: "l2", label: "bo", state: "offline", statusLabel: "offline", detail: "codex", detailMark: OFFLINE_MARK }),
  ];
  renderRail([]);
  const rows = within(screen.getByLabelText("Linked agents")).getAllByRole("button");
  // No duplicated harness text: the mark has no text of its own.
  expect(rows.map((row) => row.textContent)).toEqual(["triage", "booffline"]);
  expect(rows[0]!.getAttribute("aria-label")).toBe("triage, codex, online");
  expect(rows[0]!.querySelector(".lens-rail-lane-dot")).not.toBeNull();
  const normal = rows[0]!.querySelector('[data-presentation-mark="codex"]') as HTMLElement;
  const muted = rows[1]!.querySelector('[data-presentation-mark="codex"]') as HTMLElement;
  expect(normal.getAttribute("data-emphasis")).toBe("normal");
  expect(normal.querySelector("svg")).not.toBeNull();
  expect(muted.getAttribute("data-emphasis")).toBe("muted");
  expect(muted.style.filter).toBe("grayscale(1)");
});

it("falls back to the detail text for an unknown mark id", () => {
  linked.members = [member({ linkId: "l1", label: "triage", detail: "codex", detailMark: { ...ONLINE_MARK, id: "Claude-Code" } })];
  renderRail([]);
  const row = within(screen.getByLabelText("Linked agents")).getByRole("button");
  expect(row.textContent).toBe("triagecodex");
  expect(row.querySelector("svg")).toBeNull();
});

it("keeps the row the only tab stop and its click, Enter and focus behaviour", async () => {
  const target = member({ linkId: "l1", label: "triage", detail: "codex", detailMark: ONLINE_MARK });
  linked.members = [target];
  renderRail([]);
  const row = screen.getByRole("button", { name: "triage, codex, online" });
  // Informational mark: no nested button, no tab stop of its own.
  expect(row.querySelectorAll("button")).toHaveLength(0);
  expect(row.querySelector("[tabindex]")).toBeNull();
  fireEvent.click(row.querySelector('[data-presentation-mark="codex"]')!);
  expect(linked.open).toHaveBeenCalledWith(target);
  linked.open.mockClear();
  // A native button activates on Enter as a click; the handler is unchanged.
  fireEvent.keyDown(row, { key: "Enter" });
  fireEvent.click(row);
  expect(linked.open).toHaveBeenCalledWith(target);
  // Focusing the row shows the mark's tooltip.
  act(() => row.focus());
  expect((await screen.findByRole("tooltip")).textContent).toBe("Online");
  act(() => row.blur());
  expect(screen.queryByRole("tooltip")).toBeNull();
});
