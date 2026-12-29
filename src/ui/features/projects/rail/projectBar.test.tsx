// @vitest-environment jsdom
// Iteration 2 story 2 (C-015 to C-027, T-33): the project bar shows the
// project's Overview, Nerve Center pages, Fleet, Sessions and Sources, and an
// agent session can be linked to a second project without moving it.
import { standOnPhone } from "@/testing/phone";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React, { type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectMeta, SessionMeta } from "@/ports";
import type { ProjectDetail, ProjectRuntimeLink } from "@/runtime/types/projects";

const { docs } = vi.hoisted(() => ({
  docs: {
    plans: [
      { slug: "launch", title: "Launch plan", updated_at: 2 },
      { slug: "rail", title: "Rail plan", updated_at: 1 },
    ],
    docs: [{ slug: "guide", title: "Guide", updated_at: 1 }],
    reports: [] as unknown[],
  } as Record<string, unknown[]>,
}));

vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  listProjectDocs: async (projectId: string, kind: string) => ({ project_id: projectId, kind, docs: docs[kind] ?? [] }),
}));
vi.mock("@/ui/extensions/projects-dashboard/useProjectLinkedFleet", () => ({
  useProjectLinkedFleetAndLinks: () => ({ members: [], open: vi.fn(), links: [], refreshLinks: () => {}, isCurrent: () => true }),
}));
vi.mock("@/ui/extensions/projects-dashboard/ProjectRailAgentsChannels", () => ({
  useProjectRailAgentsChannels: () => ({ ready: false, header: null, body: null }),
}));
vi.mock("../projectProfileNavigation", () => ({
  useProjectProfileNavigation: () => ({ openProjectProfile: vi.fn() }),
}));
vi.mock("@/ui/components/PretextText", () => ({
  PretextText: ({ children, className }: { children: ReactNode; className?: string }) =>
    React.createElement("span", { className }, children),
}));
vi.mock("./sessionTree", () => ({
  SessionRow: ({ session }: { session: SessionMeta }) => React.createElement("span", null, `session ${session.id}`),
  SessionTreeList: ({ nodes }: { nodes: Array<{ session: SessionMeta }> }) =>
    React.createElement("div", { "data-testid": "own-sessions" }, nodes.map((node) => node.session.title).join(",")),
}));

import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import type { LensRuntimeContract } from "@/runtime/LensRuntimeContract";
import { publishProjectsDashboardPlace, resetProjectsDashboardPlaceForTests } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import { ProjectsRailSections } from "./ProjectsRailSections";
import {
  LENS_SESSION_LINK_KIND,
  SessionProjectLinksProvider,
  useProjectLinkIndex,
} from "./projectLinkIndex";
import { useToasts, runToastAction } from "@/stores/toasts/toasts";

const lens = { id: "p1", name: "Lens", created_at: 0, updated_at: 0, session_count: 1 } as ProjectMeta;
const nexus = { id: "p2", name: "Nexus", created_at: 0, updated_at: 0, session_count: 1 } as ProjectMeta;

function session(id: string, title: string, projectId: string): SessionMeta {
  return {
    id, title, provider: "test", scaffolds: [], created_at: 0, updated_at: 0,
    project_id: projectId, is_current: false, is_running: false,
  } as unknown as SessionMeta;
}

const own = session("s-own", "Rail work", "p1");
const visitor = session("s-nx", "Gateway fix", "p2");

/** A tiny in-memory project store behind the runtime's projects domain. */
function projectStore(initial: Record<string, ProjectRuntimeLink[]> = {}) {
  const links = new Map(Object.entries(initial));
  let nextId = 1;
  const detail = (projectId: string): ProjectDetail => ({
    project: { id: projectId } as ProjectDetail["project"],
    resources: projectId === "p1"
      ? [
          { id: "r1", project_id: "p1", kind: "repo", label: "egregore-lens", uri: "file:///w/lens", path: "/w/lens", role: "supporting", trust_level: "trusted", created_at: 0, updated_at: 0, metadata: {} },
          { id: "r2", project_id: "p1", kind: "folder", label: ".internal", uri: "file:///w/i", path: "/w/i", role: "internal", trust_level: "trusted", created_at: 0, updated_at: 0, metadata: {} },
        ]
      : [],
    resource_relations: [],
    runtime_links: links.get(projectId) ?? [],
    work_links: [],
    sessions: [],
  });
  const projects = {
    get: vi.fn(async (projectId: string) => detail(projectId)),
    addRuntimeLink: vi.fn(async (projectId: string, input: { kind: string; source: string; target_id: string; metadata?: Record<string, unknown> }) => {
      const row: ProjectRuntimeLink = {
        id: `link-${nextId++}`, project_id: projectId, kind: input.kind, source: input.source, target_id: input.target_id,
        role: "related", created_at: 0, updated_at: 0, metadata: input.metadata ?? {}, provider_id: null, integration_id: null,
      };
      links.set(projectId, [...(links.get(projectId) ?? []), row]);
      return detail(projectId);
    }),
    removeRuntimeLink: vi.fn(async (projectId: string, linkId: string) => {
      links.set(projectId, (links.get(projectId) ?? []).filter((row) => row.id !== linkId));
      return detail(projectId);
    }),
  };
  return { projects, links };
}

function sessionLink(projectId: string, sessionId: string): ProjectRuntimeLink {
  return {
    id: `seed-${projectId}-${sessionId}`, project_id: projectId, kind: LENS_SESSION_LINK_KIND, source: "lens",
    target_id: sessionId, role: "related", created_at: 0, updated_at: 0, metadata: {}, provider_id: null, integration_id: null,
  };
}

function Bar({ scope = lens, dashboardActive = false, onOpenProjectPlace, onOpenFiles, onOpenSession }: {
  scope?: ProjectMeta;
  dashboardActive?: boolean;
  onOpenProjectPlace?: (...args: unknown[]) => void;
  onOpenFiles?: () => void;
  onOpenSession?: (id: string) => void;
}) {
  const sessions = [own, visitor];
  const index = useProjectLinkIndex([lens, nexus], sessions);
  const noop = vi.fn();
  const props = new Proxy(
    {
      activeAncestorIds: new Set<string>(),
      activeDashboardProjectId: dashboardActive ? scope.id : null,
      allSessions: sessions,
      deletingSessionIds: new Set<string>(),
      generatingNameIds: new Set<string>(),
      isPinned: () => false,
      onOpenProjectPlace: onOpenProjectPlace ?? noop,
      onOpenFiles: onOpenFiles ?? noop,
      onOpenSession: onOpenSession ?? noop,
      projectGroups: [],
      projectNameById: new Map([["p1", "Lens"], ["p2", "Nexus"]]),
      projects: [lens, nexus],
      projectsError: null,
      projectsHomeActive: false,
      projectRailScope: {
        project: scope,
        sessions: sessions.filter((entry) => entry.project_id === scope.id),
        runningSessions: [],
      },
      sessionSourceById: new Map(),
      sessionTree: [],
      shouldHighlightSession: () => false,
      view: "recent",
    } as Record<string, unknown>,
    { get: (target, key: string) => (key in target ? target[key] : noop) },
  );
  return (
    <SessionProjectLinksProvider value={{ index, projects: [lens, nexus], currentProjectId: scope.id }}>
      <ProjectsRailSections {...(props as unknown as React.ComponentProps<typeof ProjectsRailSections>)} />
    </SessionProjectLinksProvider>
  );
}

function renderBar(store: ReturnType<typeof projectStore>, props: React.ComponentProps<typeof Bar> = {}) {
  const runtime = createTestRuntime({ projects: store.projects as unknown as LensRuntimeContract["projects"] });
  return render(
    <LensRuntimeProvider runtime={runtime}>
      <Bar {...props} />
    </LensRuntimeProvider>,
  );
}

function ToastProbe() {
  const toasts = useToasts();
  return <div data-testid="toasts">{toasts.map((entry) => `${entry.message}|${entry.actionLabel ?? ""}|${entry.id}`).join("\n")}</div>;
}

beforeEach(() => {
  // The phone keeps the whole project in its rail; elsewhere only the pages of it stand there.
  standOnPhone();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetProjectsDashboardPlaceForTests();
});

describe("project bar order and Overview (C-015)", () => {
  it("lists Overview, Nerve Center, Fleet, Sessions and Sources in v27 order", () => {
    renderBar(projectStore());
    const bands = [...document.querySelectorAll("[data-rail-band^='project-']")].map((band) => band.getAttribute("aria-label"));
    expect(bands).toEqual(["Nerve Center", "Fleet", "Agent sessions", "Sources"]);
    expect(screen.getByRole("button", { name: "Overview" })).toBeTruthy();
  });

  it("opens the Overview tab directly and marks it while the Control Center shows Overview", () => {
    const onOpenProjectPlace = vi.fn();
    renderBar(projectStore(), { dashboardActive: true, onOpenProjectPlace });
    const overview = screen.getByRole("button", { name: "Overview" });
    expect(overview.getAttribute("aria-current")).toBe("page");
    fireEvent.click(overview);
    expect(onOpenProjectPlace).toHaveBeenCalledWith("p1", { tab: "overview", page: null });
    act(() => publishProjectsDashboardPlace("p1", { tab: "action-board", page: null }));
    expect(screen.getByRole("button", { name: "Overview" }).getAttribute("aria-current")).toBeNull();
  });

  it("switches project from the project's own menu", async () => {
    renderBar(projectStore());
    expect(screen.getByRole("button", { name: "Switch project" })).toBeTruthy();
  });
});

describe("Nerve Center in the bar (C-016 to C-018)", () => {
  it("shows the page count, the kinds with counts, and a kind's pages with the open page marked", async () => {
    const onOpenProjectPlace = vi.fn();
    renderBar(projectStore(), { dashboardActive: true, onOpenProjectPlace });
    const band = screen.getByRole("region", { name: "Nerve Center" });
    await waitFor(() => expect(within(band).getByRole("button", { name: /^Plans/ }).textContent).toContain("2"));
    expect(band.textContent).toMatch(/Nerve Center\s*3/);
    fireEvent.click(within(band).getByRole("button", { name: "Home" }));
    expect(onOpenProjectPlace).toHaveBeenLastCalledWith("p1", { tab: "nerve-center", page: null });
    fireEvent.click(within(band).getByRole("button", { name: /^Plans/ }));
    fireEvent.click(within(band).getByRole("button", { name: "Rail plan" }));
    expect(onOpenProjectPlace).toHaveBeenLastCalledWith("p1", { tab: "nerve-center", page: { kind: "plans", slug: "rail" } });
    act(() => publishProjectsDashboardPlace("p1", { tab: "nerve-center", page: { kind: "plans", slug: "rail" } }));
    expect(within(band).getByRole("button", { name: "Rail plan" }).getAttribute("aria-current")).toBe("page");
    expect(within(band).getByRole("button", { name: "Home" }).getAttribute("aria-current")).toBeNull();
  });
});

describe("Sources (C-027)", () => {
  it("lists the project's linked folders and repos, never its bookkeeping folders, and opens Files", async () => {
    const onOpenFiles = vi.fn();
    renderBar(projectStore(), { onOpenFiles });
    const band = screen.getByRole("region", { name: "Sources" });
    await waitFor(() => expect(within(band).getByRole("button", { name: "egregore-lens" })).toBeTruthy());
    expect(within(band).queryByText(".internal")).toBeNull();
    expect(band.textContent).toMatch(/Sources\s*1/);
    fireEvent.click(within(band).getByRole("button", { name: "egregore-lens" }));
    expect(onOpenFiles).toHaveBeenCalledTimes(1);
    expect(within(band).getByRole("button", { name: "Add folder to Lens" })).toBeTruthy();
  });
});

describe("an agent session in two projects (T-33, ruling 1)", () => {
  it("shows a session linked from another project without moving it, in both projects", async () => {
    const store = projectStore({ p1: [sessionLink("p1", "s-nx")] });
    const onOpenSession = vi.fn();
    renderBar(store, { onOpenSession });
    const band = screen.getByRole("region", { name: "Agent sessions" });
    const linked = await within(band).findByRole("group", { name: "Linked agent sessions" });
    // Lens shows its own session and the linked one; the linked row names its home.
    expect(within(band).getByTestId("own-sessions").textContent).toBe("Rail work");
    expect(within(linked).getByRole("button", { name: /^Gateway fix/ }).textContent).toContain("Nexus");
    expect(band.textContent).toMatch(/Sessions\s*2/);
    fireEvent.click(within(linked).getByRole("button", { name: /^Gateway fix/ }));
    expect(onOpenSession).toHaveBeenCalledWith("s-nx");
    // Its home project still lists it as its own: the link moved nothing.
    cleanup();
    renderBar(store, { scope: nexus });
    expect(screen.getByTestId("own-sessions").textContent).toBe("Gateway fix");
    expect(visitor.project_id).toBe("p2");
  });

  it("unlinks only the association and offers Undo", async () => {
    const store = projectStore({ p1: [sessionLink("p1", "s-nx")] });
    const runtime = createTestRuntime({ projects: store.projects as unknown as LensRuntimeContract["projects"] });
    render(
      <LensRuntimeProvider runtime={runtime}>
        <Bar />
        <ToastProbe />
      </LensRuntimeProvider>,
    );
    const unlink = await screen.findByRole("button", { name: "Unlink Gateway fix" });
    fireEvent.click(unlink);
    await waitFor(() => expect(screen.queryByRole("group", { name: "Linked agent sessions" })).toBeNull());
    expect(store.projects.removeRuntimeLink).toHaveBeenCalledWith("p1", "seed-p1-s-nx");
    const toast = screen.getByTestId("toasts").textContent ?? "";
    expect(toast).toContain("Unlinked “Gateway fix” from Lens. The agent session itself stays.|Undo|");
    act(() => runToastAction(toast.split("|")[2]!.trim()));
    await screen.findByRole("group", { name: "Linked agent sessions" });
    expect(store.projects.addRuntimeLink).toHaveBeenCalledWith("p1", expect.objectContaining({
      kind: LENS_SESSION_LINK_KIND, source: "lens", target_id: "s-nx",
    }));
  });
});
