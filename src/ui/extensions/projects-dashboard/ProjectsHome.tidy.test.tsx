// @vitest-environment jsdom
// Iteration 2 story 7 (C-125 to C-130): the Projects Center home filters
// projects, refreshes its readers, peeks a project's active tickets, and
// shows a skeleton while loading and a clear-filter state when nothing matches.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import type { AgentHealthAlert } from "@/ports/attention";
import { registerAgentHealthSource } from "@/ui/extensions/host";
import type { PersistedActionItem } from "@/ui/extensions/host";
import { ProjectsHome } from "./ProjectsHome";
import { ProjectsHomeCards } from "./ProjectsHomeCards";
import { previewTickets, ProjectsHomePreview } from "./ProjectsHomePreview";

// One runtime object: a new one per render re-runs the home's sessions read forever.
const { mockProjects, mockRuntime } = vi.hoisted(() => ({
  mockRuntime: {
    sessions: { list: async () => ({ sessions: [] }) },
    projects: { getManager: async () => ({ status: "unset", project_id: "p1", link: null }) },
  },
  mockProjects: [
    { id: "p1", name: "Lens", description: "What Lens is doing now.", status: "active", session_count: 0 },
    { id: "p2", name: "Nexus", status: "active", session_count: 0 },
  ],
}));

vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntime: () => mockRuntime,
}));
vi.mock("./useProjectOpenDecisions", () => ({
  useProjectOpenDecisions: () => ({ view: { state: "current", decisions: [] } }),
}));
vi.mock("./useProjectActivity", () => ({
  useProjectActivity: () => ({ items: [], loading: false, error: null }),
}));
vi.mock("./ProjectsHomeFleet", async () => ({
  ...(await vi.importActual<typeof import("./ProjectsHomeFleet")>("./ProjectsHomeFleet")),
  useProjectsHomeFleet: () => ({
    members: [], links: [], open: vi.fn(), manager: null, working: 0, refreshLinks: vi.fn(), loaded: true, isCurrent: () => true,
  }),
}));
vi.mock("@/ui/extensions/host", async () => ({
  ...(await vi.importActual<typeof import("@/ui/extensions/host")>("@/ui/extensions/host")),
  TaskDiscussionSummaries: Object.assign(({ children }: { children: React.ReactNode }) => children, { useProject: () => ({ threads: [] }) }),
  projectActionables: () => [],
  useActionColumnScopes: () => {},
  useActionColumnsRevision: () => 0,
}));

afterEach(cleanup);

let n = 0;
function ticket(overrides: Partial<PersistedActionItem>): PersistedActionItem {
  n += 1;
  return {
    id: `t${n}`, ref: `T-${n}`, title: `Ticket ${n}`, status: "in_progress", egregoreProjectId: "p1",
    updatedAt: n, parent_id: null,
    ...overrides,
  } as PersistedActionItem;
}

function home(props: Partial<Parameters<typeof ProjectsHome>[0]> = {}) {
  return (
    <ProjectsHome
      projects={mockProjects as never}
      actions={[]}
      actionsUnavailable={false}
      projectsLoaded
      homePaneId="home"
      onOpenProject={vi.fn()}
      onOpenItem={vi.fn()}
      {...props}
    />
  );
}

describe("Projects Center header (C-125)", () => {
  it("pins above newer activity across remounts and restores activity order on unpin", () => {
    const projects = mockProjects.map((project, index) => ({ ...project, updated_at: 100 - index }));
    const show = () => render(home({ projects: projects as never }));
    const first = () => screen.getAllByRole("button", { name: /^(Lens|Nexus)$/ })[0].getAttribute("aria-label");
    const view = show();
    expect(first()).toBe("Lens");
    fireEvent.click(screen.getByRole("button", { name: "Pin Nexus" }));
    expect(first()).toBe("Nexus");
    view.unmount();
    show();
    expect(first()).toBe("Nexus");
    fireEvent.click(screen.getByRole("button", { name: "Pin Nexus" }));
    expect(first()).toBe("Lens");
  });

  it.each([true, false])("restores project position with a dedicated list scroll area %s", async local => {
    const returnTo = { current: null };
    const show = () => render(<div className="lens-projects-dashboard">
      <style>{local ? ".ph-cards-section { overflow-y: auto; }" : ".ph-cards-section { overflow-y: visible; }"}</style>
      {home({ returnTo, homeActive: true })}
    </div>);
    const selector = local ? ".ph-cards-section" : ".lens-projects-dashboard";
    const view = show();
    view.container.querySelector(selector)!.scrollTop = 135;
    fireEvent.click(view.container.querySelector<HTMLButtonElement>("[data-project-open]")!);
    expect(returnTo.current).toMatchObject({ top: 135 });
    view.unmount();
    const next = show();
    await waitFor(() => expect(next.container.querySelector(selector)!.scrollTop).toBe(135));
    expect(document.activeElement?.hasAttribute("data-project-open")).toBe(true);
  });

  it("filters the project cards by name or purpose and clears an empty match", () => {
    render(home());
    const filter = screen.getByRole("searchbox", { name: "Filter projects" });
    expect(screen.getByRole("button", { name: "Lens" })).toBeTruthy();
    fireEvent.change(filter, { target: { value: "nex" } });
    expect(screen.queryByRole("button", { name: "Lens" })).toBeNull();
    expect(screen.getByRole("button", { name: "Nexus" })).toBeTruthy();
    fireEvent.change(filter, { target: { value: "doing now" } });
    expect(screen.getByRole("button", { name: "Lens" })).toBeTruthy();
    fireEvent.change(filter, { target: { value: "zzz" } });
    expect(screen.getByText("No projects match “zzz”.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect((filter as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("button", { name: "Nexus" })).toBeTruthy();
  });

  it("Refresh re-reads projects, sessions and tickets", async () => {
    const projectsRefresh = vi.fn();
    const sessionsRefresh = vi.fn();
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, projectsRefresh);
    window.addEventListener("lens:sessions-refresh", sessionsRefresh);
    // A stable snapshot: a new array per read would re-render forever.
    const none: PersistedActionItem[] = [];
    const source = { getSnapshot: () => none, subscribe: () => () => {}, refresh: vi.fn(async () => none) };
    try {
      render(home({ actionItemsSource: source }));
      const header = screen.getByRole("heading", { name: "Projects Center" }).closest("header")!;
      fireEvent.click(within(header).getByRole("button", { name: /Refresh/ }));
      expect(projectsRefresh).toHaveBeenCalledTimes(1);
      expect(sessionsRefresh).toHaveBeenCalled();
      expect(source.refresh).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(within(header).getByRole("button", { name: /Refresh/ }).hasAttribute("disabled")).toBe(false));
    } finally {
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, projectsRefresh);
      window.removeEventListener("lens:sessions-refresh", sessionsRefresh);
    }
  });
});

describe("Project peek (C-127)", () => {
  it("keeps at most four open tickets, most active first, never done items or subtasks", () => {
    const story = ticket({ status: "in_review" });
    const items = [
      ticket({ status: "todo" }),
      story,
      ticket({ status: "in_progress" }),
      ticket({ status: "done" }),
      ticket({ status: "in_progress", parent_id: story.id }),
      ticket({ status: "in_progress", egregoreProjectId: "p2" }),
      ticket({ status: "blocked" }),
      ticket({ status: "in_progress" }),
    ];
    const shown = previewTickets("p1", items);
    expect(shown).toHaveLength(4);
    expect(shown.every((item) => item.egregoreProjectId === "p1" && !item.parent_id && item.status !== "done")).toBe(true);
    expect(shown[0]!.status).toBe("in_progress");
  });

  it("shows the purpose and the tickets with Open, beside Go to project and Close", () => {
    const onOpenTicket = vi.fn();
    const items = [ticket({ title: "Rail plates", ref: "T-526" }), ticket({ title: "No ref yet", ref: null })];
    render(<ProjectsHomeCards rows={[{ project: mockProjects[0] as never, working: 1, needs: 0, blocked: 0, review: 0, manager: null }]}
      archived={[]} expandedId="p1" onExpand={vi.fn()} onGo={vi.fn()} onRestore={vi.fn()}
      renderPreview={(project) => <ProjectsHomePreview project={project} items={items} onOpenTicket={onOpenTicket} />}
      renderNeeds={() => <span>needs</span>} />);
    const panel = screen.getByRole("region", { name: "Lens details" });
    expect(within(panel).getByText("What Lens is doing now.")).toBeTruthy();
    expect(within(panel).getByText("Active tickets")).toBeTruthy();
    expect(within(panel).queryByText("Lens")).toBeNull();
    const list = within(panel).getByRole("region", { name: "Active tickets in Lens" });
    fireEvent.click(within(list).getByRole("button", { name: "Open T-526" }));
    expect(onOpenTicket).toHaveBeenCalledWith("T-526");
    expect(within(list).getByRole("button", { name: "Open No ref yet" }).hasAttribute("disabled")).toBe(true);
    expect(within(panel).getByRole("button", { name: /Go to project/ })).toBeTruthy();
    expect(within(panel).getByRole("button", { name: "Close" })).toBeTruthy();
    expect(within(panel).getByText("needs")).toBeTruthy();
  });

  it("says when tickets cannot be read rather than claiming none", () => {
    render(<ProjectsHomePreview project={mockProjects[1] as never} items={[]} unavailable onOpenTicket={vi.fn()} />);
    expect(screen.getByText("Tickets are not available right now")).toBeTruthy();
  });
});

describe("loading and the cards heading (C-126, C-130)", () => {
  it("draws skeleton cards with a status while the first read is on its way", () => {
    render(<ProjectsHomeCards rows={[]} archived={[]} loading expandedId={null} onExpand={vi.fn()} onGo={vi.fn()}
      onRestore={vi.fn()} renderNeeds={() => null} />);
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Loading projects…");
    expect(status.querySelectorAll(".ph-skeleton-card")).toHaveLength(4);
  });

  it("heads the cards with their count and the peek hint", () => {
    render(home());
    const heading = screen.getByRole("heading", { name: "Projects" }).parentElement!;
    expect(heading.textContent).toMatch(/Projects\s*2\s*Open a project or use its counts to preview active tickets/);
  });
});

// Gate 3 ruling (A-chat.md): no separate Agent health group; health
// alerts sit in the one Needs you card after approvals and questions, oldest first.
describe("agent health in Needs you", () => {
  it("lists health alerts inside the Needs you card, oldest first, with no Agent health group", () => {
    const open = vi.fn();
    const agent = { name: "navigator", harnessLabel: "agy" };
    const alerts: AgentHealthAlert[] = [
      { key: "h2", kind: "unreachable", title: "scribe is not taking input", agent: { ...agent, name: "scribe" }, sinceMs: 2_000 },
      { key: "h1", kind: "setup", title: "navigator needs setup in its terminal", agent, sinceMs: 1_000, open },
    ];
    const off = registerAgentHealthSource({ getSnapshot: () => alerts, subscribe: () => () => {} });
    try {
      render(home());
      expect(screen.queryByRole("region", { name: "Agent health" })).toBeNull();
      expect(screen.queryByText("Agent health")).toBeNull();
      const rows = screen.getByTestId("needs-you-health");
      expect(rows.closest(".ph-needs")).toBeTruthy();
      expect(screen.queryByRole("heading", { name: /Agents waiting/ })).toBeNull();
      expect([...rows.querySelectorAll(".ph-manager")].map((chip) => chip.textContent)).toEqual(["navigator", "scribe"]);
      expect(rows.querySelectorAll(".ph-manager svg")).toHaveLength(2);
      expect([...rows.querySelectorAll(".ph-health-status")].map((row) => row.textContent)).toEqual([
        "Needs setup or sign-in", "Not accepting input",
      ]);
      const disclosure = screen.getByRole("button", { name: /Needs you/ });
      fireEvent.click(disclosure);
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByRole("button", { name: "Open navigator’s lane" })).toBeNull();
      fireEvent.click(disclosure);
      expect(disclosure.getAttribute("aria-expanded")).toBe("true");
      const reopened = screen.getByTestId("needs-you-health");
      expect(within(reopened).getAllByRole("button")).toHaveLength(1);
      fireEvent.click(within(reopened).getByRole("button", { name: "Open navigator’s lane" }));
      expect(open).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });
});

it("counts tickets separately from projects and sorts the portfolio without losing search", () => {
  render(home({ actions: [ticket({}), ticket({})] }));
  expect(screen.getByRole("button", { name: "In progress 2" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "In progress 2" }));
  expect(screen.queryByRole("button", { name: "Nexus" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "All 2" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "n" } });
  fireEvent.change(screen.getByRole("combobox", { name: "Sort projects" }), { target: { value: "name" } });
  expect(screen.getAllByRole("button", { name: /^(Lens|Nexus)$/ }).map(b => b.getAttribute("aria-label"))).toEqual(["Lens", "Nexus"]);
  expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("n");
});

it("avoids the initial session scan for empty rosters but coalesces later session signals", async () => {
  let finish!: (result: { sessions: never[] }) => void;
  const read = vi.spyOn(mockRuntime.sessions, "list").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  try {
    render(home());
    expect(read).not.toHaveBeenCalled();
    act(() => {
      for (let i = 0; i < 5; i++) window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
    });
    expect(read).toHaveBeenCalledOnce();
    await act(async () => finish({ sessions: [] }));
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    read.mockRestore();
  }
});

it("paints the first portfolio batch before mounting all remaining readers without a scroll", async () => {
  const projects = Array.from({ length: 8 }, (_, i) => ({ ...mockProjects[0], id: String(i), name: "Portfolio " + i }));
  vi.useFakeTimers();
  try {
    render(home({ projects: projects as never }));
    expect(screen.getByRole("button", { name: "Portfolio 0" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Portfolio 7" })).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(60));
    expect(screen.getByRole("button", { name: "Portfolio 7" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "All 8" })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});
