// @vitest-environment jsdom
// The Projects Center reads its sessions sparingly, and picks a project's open tickets.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersistedActionItem } from "@/ui/extensions/host";
import { ProjectsRoomFigures } from "./ProjectsRoomList";
import { ProjectsHome } from "./ProjectsHome";
import { previewTickets } from "./ProjectsHomePreview";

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

describe("the open tickets of a project", () => {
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

it("mounts the first projects at once and the remaining readers without a scroll", async () => {
  const projects = Array.from({ length: 8 }, (_, i) => ({ ...mockProjects[0], id: String(i), name: "Portfolio " + i }));
  vi.useFakeTimers();
  try {
    render(<><ProjectsRoomFigures paneId="home" instead={null} />
      {home({ projects: projects as never })}</>);
    expect(screen.getByRole("button", { name: /^Portfolio 0/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Portfolio 7/ })).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(60));
    expect(screen.getByRole("button", { name: /^Portfolio 7/ })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});
