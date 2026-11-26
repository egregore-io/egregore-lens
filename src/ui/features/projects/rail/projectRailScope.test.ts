import { describe, expect, it } from "vitest";
import type { ProjectMeta, SessionMeta } from "@/ports";
import {
  buildActiveProjectRailScope,
  projectDashboardProjectId,
  projectsDashboardHomeActive,
  recentProjectSessionsForRail,
} from "./projectRailScope";

describe("project rail scope", () => {
  it("detects the aggregate Projects Center surface", () => {
    expect(
      projectsDashboardHomeActive({
        id: "surface",
        kind: "extension",
        title: "Projects",
        closePolicy: "close-leaf",
        regionAffinity: "main",
        extensionId: "lens.projects",
        extensionSurfaceId: "projects-dashboard",
        params: {},
      }),
    ).toBe(true);
  });

  it("returns the five newest non-archived project sessions and total", () => {
    const projected = recentProjectSessionsForRail([
      ...Array.from({ length: 7 }, (_, index) =>
        session({
          id: `p${index}`,
          project_id: "p1",
          updated_at: index,
        }),
      ),
      session({ id: "unscoped", updated_at: 100 }),
      session({ id: "archived", project_id: "p1", archived_at: 1, updated_at: 200 }),
    ]);

    expect(projected.limit).toBe(5);
    expect(projected.total).toBe(7);
    expect(projected.visible.map((item) => item.id)).toEqual([
      "p6",
      "p5",
      "p4",
      "p3",
      "p2",
    ]);
  });

  it("detects active project dashboard surfaces", () => {
    expect(
      projectDashboardProjectId({
        id: "surface",
        kind: "extension",
        title: "Projects",
        closePolicy: "close-leaf",
        regionAffinity: "main",
        extensionId: "lens.projects",
        extensionSurfaceId: "projects-dashboard",
        params: { projectId: "p1" },
      }),
    ).toBe("p1");

    expect(
      projectDashboardProjectId({
        id: "surface",
        kind: "extension",
        title: "Projects",
        closePolicy: "close-leaf",
        regionAffinity: "main",
        extensionId: "lens.projects",
        extensionSurfaceId: "projects-dashboard",
        params: { projectId: "" },
      }),
    ).toBeNull();
  });

  it("keeps the project scope through any project-scoped extension surface", () => {
    // Coding Mode (and any future project surface) declares its project via
    // params.projectId; the rail must not drop the fleet when it takes main.
    expect(
      projectDashboardProjectId({
        id: "surface",
        kind: "extension",
        title: "Coding Mode",
        closePolicy: "locked",
        regionAffinity: "main",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding",
        params: { projectId: "p1", sessionId: "s1" },
      }),
    ).toBe("p1");

    expect(
      projectDashboardProjectId({
        id: "surface",
        kind: "chat",
        title: "Chat",
        closePolicy: "close-leaf",
        regionAffinity: "main",
        params: { projectId: "p1" },
      }),
    ).toBeNull();
  });

  it("builds a non-archived project fleet with running sessions first", () => {
    const scope = buildActiveProjectRailScope({
      projectId: "p1",
      projects: [project({ id: "p1" })],
      sessions: [
        session({ id: "idle", project_id: "p1", updated_at: 20 }),
        session({ id: "running", project_id: "p1", is_running: true, updated_at: 10 }),
        session({ id: "archived", project_id: "p1", archived_at: 1 }),
        session({ id: "other", project_id: "p2" }),
      ],
    });

    expect(scope?.sessions.map((item) => item.id)).toEqual(["running", "idle"]);
    expect(scope?.runningSessions.map((item) => item.id)).toEqual(["running"]);
  });
});

function project(overrides: Partial<ProjectMeta>): ProjectMeta {
  return {
    id: "p1",
    name: "Project",
    updated_at: 0,
    session_count: 0,
    ...overrides,
    created_at: overrides.created_at ?? 0,
  };
}

function session(overrides: Partial<SessionMeta>): SessionMeta {
  return {
    id: "s1",
    title: "Session",
    provider: "test",
    scaffolds: [],
    created_at: 0,
    updated_at: 0,
    is_current: false,
    ...overrides,
  };
}
