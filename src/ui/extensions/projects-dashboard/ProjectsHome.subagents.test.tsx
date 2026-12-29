// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { buildProjectFleetLinkMembers, type ProjectFleetProvider } from "./projectFleet";
import { ProjectsHome } from "./ProjectsHome";

const { mockFleets, mockProjects } = vi.hoisted(() => ({
  mockFleets: new Map<string, { members: any[]; links: ProjectRuntimeLink[] }>(),
  mockProjects: [
    { id: "p1", name: "Alpha", status: "active", session_count: 0 },
    { id: "p2", name: "Beta", status: "active", session_count: 0 },
  ],
}));

vi.mock("@/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime")>();
  return {
    ...actual,
    useLensRuntime: () => ({
      sessions: { list: vi.fn().mockResolvedValue({ sessions: [] }) },
      projects: { getManager: vi.fn().mockResolvedValue({ status: "unset", project_id: "p1", link: null }) },
    }),
  };
});

vi.mock("./useProjectOpenDecisions", () => ({
  useProjectOpenDecisions: () => ({ view: { state: "current", decisions: [] } }),
}));

vi.mock("./useProjectActivity", () => ({
  useProjectActivity: () => ({ items: [], loading: false, error: null }),
}));

vi.mock("./ProjectsHomeFleet", async () => {
  const actual = await vi.importActual<typeof import("./ProjectsHomeFleet")>("./ProjectsHomeFleet");
  return {
    ...actual,
    useProjectsHomeFleet: (projectId: string) => ({
      members: mockFleets.get(projectId)?.members ?? [],
      links: mockFleets.get(projectId)?.links ?? [],
      open: vi.fn(),
      manager: null,
      working: 0,
      refreshLinks: vi.fn(),
      loaded: true,
      isCurrent: () => true,
    }),
  };
});

vi.mock("@/ui/extensions/host", async () => {
  const actual = await vi.importActual<typeof import("@/ui/extensions/host")>("@/ui/extensions/host");
  return {
    ...actual,
    TaskDiscussionSummaries: { useProject: () => ({ threads: [] }) },
    projectActionables: () => [],
    useActionColumnScopes: () => {},
    useActionColumnsRevision: () => 0,
  };
});

afterEach(cleanup);

describe("ProjectsHome subagents machine total", () => {
  beforeEach(() => {
    mockFleets.clear();
  });

  it("deduplicates an agent linked to two projects so subagents are counted once", () => {
    const now = Date.now();
    const sharedSubagent = {
      id: "sub-shared",
      who: "researcher",
      task: "Analyze cross-project contract",
      model: "claude-sonnet-4-5",
      startedAt: now - 18_000,
      live: true,
    };
    const otherSubagent = {
      id: "sub-bot",
      who: "tester",
      task: "Run tests",
      startedAt: now - 6_000,
      live: true,
    };

    const provider = (rows: any[]): ProjectFleetProvider => ({
      extensionId: "lens.nexus",
      integrationId: "nexus",
      providerTitle: "Nexus",
      declaration: { label: "Linked agent", kinds: ["nexus-agent"] },
      rows,
    });

    const linkP1: ProjectRuntimeLink = {
      id: "link-p1-ace",
      project_id: "p1",
      kind: "nexus-agent",
      source: "http://127.0.0.1:4551",
      target_id: "a_ace",
      role: "member",
      provider_id: null,
      integration_id: null,
      created_at: 0,
      updated_at: 0,
      metadata: { label: "Ace" },
    };
    const linkProjectSpecialist: ProjectRuntimeLink = { ...linkP1, id: "link-p2-ace", project_id: "p2" };
    const linkProjectWorker: ProjectRuntimeLink = {
      ...linkP1,
      id: "link-p2-bot",
      project_id: "p2",
      target_id: "a_bot",
      metadata: { label: "Bot" },
    };

    mockFleets.set("p1", {
      links: [linkP1],
      members: buildProjectFleetLinkMembers({
        projectId: "p1",
        links: [linkP1],
        providers: [
          provider([
            {
              linkId: "link-p1-ace",
              label: "Ace",
              state: "online",
              agentId: "a_ace",
              sessionId: "s_ace",
              subagents: [sharedSubagent],
            },
          ]),
        ],
      }),
    });
    mockFleets.set("p2", {
      links: [linkProjectSpecialist, linkProjectWorker],
      members: buildProjectFleetLinkMembers({
        projectId: "p2",
        links: [linkProjectSpecialist, linkProjectWorker],
        providers: [
          provider([
            {
              linkId: "link-p2-ace",
              label: "Ace",
              state: "online",
              agentId: "a_ace",
              sessionId: "s_ace",
              subagents: [sharedSubagent],
            },
            {
              linkId: "link-p2-bot",
              label: "Bot",
              state: "online",
              agentId: "a_bot",
              sessionId: "s_bot",
              subagents: [otherSubagent],
            },
          ]),
        ],
      }),
    });

    render(
      <ProjectsHome
        projects={mockProjects as any}
        actions={[]}
        actionsUnavailable={false}
        projectsLoaded
        homePaneId="home"
        onOpenProject={vi.fn()}
        onOpenItem={vi.fn()}
      />,
    );

    // The list of the projects says it, in the rail or behind the title of the page.
    fireEvent.click(screen.getByTitle("Choose a project"));
    const chip = screen.getByTestId("projects-home-subagents");
    expect(chip.textContent).toBe("2");

    fireEvent.click(chip);
    expect(screen.getByText("Ace")).toBeTruthy();
    expect(screen.getByText("Bot")).toBeTruthy();
    expect(screen.getByText("researcher")).toBeTruthy();
    expect(screen.getByText("Analyze cross-project contract")).toBeTruthy();
    expect(screen.getByText("claude-sonnet-4-5")).toBeTruthy();
    expect(screen.getByText("tester")).toBeTruthy();
  });

  it("hides the header chip when zero subagents are running", () => {
    render(
      <ProjectsHome
        projects={mockProjects as any}
        actions={[]}
        actionsUnavailable={false}
        projectsLoaded
        homePaneId="home"
        onOpenProject={vi.fn()}
        onOpenItem={vi.fn()}
      />,
    );
    expect(screen.queryByTestId("projects-home-subagents")).toBeNull();
  });
});
