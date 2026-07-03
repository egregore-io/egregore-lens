import { describe, expect, it } from "vitest";
import {
  buildProjectFleetSummary,
} from "./projectFleet";
import type { ProjectDetail, ProjectMeta } from "@/runtime/types/projects";
import type { SessionMeta } from "@/runtime/types/sessions";

describe("project dashboard fleet model", () => {
  it("sorts running sessions first and exposes profile, agent, repo, and task state", () => {
    const summary = buildProjectFleetSummary({
      activeInFlight: false,
      activeSessionMeta: null,
      detail: projectDetail("p1", [
        session({ id: "idle", project_id: "p1", updated_at: 20 }),
        session({
          id: "run",
          active_task_id: "task-1",
          agent_name: "Build agent",
          is_running: true,
          profile_name: "Builder",
          project_id: "p1",
          updated_at: 10,
        }),
      ]),
      projects: [],
      scope: { kind: "project", projectId: "p1" },
      sessions: [
        session({ id: "idle", project_id: "p1", updated_at: 20 }),
        session({
          id: "run",
          active_task_id: "task-1",
          agent_name: "Build agent",
          is_running: true,
          profile_name: "Builder",
          project_id: "p1",
          updated_at: 10,
        }),
      ],
    });

    expect(summary.runningCount).toBe(1);
    expect(summary.members[0]).toMatchObject({
      id: "run",
      agentLabel: "Build agent",
      profileLabel: "Builder",
      repoLabel: "Lens repo",
      status: "running",
      statusLabel: "running · task-1",
    });
  });

  it("overlays the active in-flight session state", () => {
    const summary = buildProjectFleetSummary({
      activeInFlight: true,
      activeSessionMeta: session({
        id: "active",
        active_task_id: "live-task",
        project_id: "p1",
      }),
      detail: projectDetail("p1", []),
      projects: [],
      scope: { kind: "project", projectId: "p1" },
      sessions: [session({ id: "active", project_id: "p1" })],
    });

    expect(summary.members[0]).toMatchObject({
      id: "active",
      status: "running",
      taskId: "live-task",
    });
  });

  it("separates concierge sessions from worker running and idle counts", () => {
    const summary = buildProjectFleetSummary({
      activeInFlight: false,
      activeSessionMeta: null,
      detail: projectDetail("p1", []),
      projects: [],
      scope: { kind: "project", projectId: "p1" },
      sessions: [
        session({
          id: "concierge",
          profile_id: "project-concierge:p1",
          project_id: "p1",
          terminal_chat_kind: "concierge",
        }),
        session({ id: "worker", is_running: true, project_id: "p1" }),
      ],
    });

    expect(summary.runningCount).toBe(1);
    expect(summary.idleCount).toBe(0);
    expect(summary.members.find((member) => member.id === "concierge")).toMatchObject({
      id: "concierge",
      concierge: true,
      status: "concierge",
      statusLabel: "concierge",
    });
  });

  it("filters project scope and labels home sessions by project", () => {
    const projects: ProjectMeta[] = [
      project("p1", "Lens"),
      project("p2", "Runtime"),
    ];
    const sessions = [
      session({ id: "lens", project_id: "p1" }),
      session({ id: "runtime", project_id: "p2" }),
      session({ id: "archived", archived_at: 10, project_id: "p1" }),
    ];

    const projectSummary = buildProjectFleetSummary({
      activeInFlight: false,
      activeSessionMeta: null,
      detail: projectDetail("p1", []),
      projects,
      scope: { kind: "project", projectId: "p1" },
      sessions,
    });
    expect(projectSummary.members.map((member) => member.id)).toEqual(["lens"]);

    const homeSummary = buildProjectFleetSummary({
      activeInFlight: false,
      activeSessionMeta: null,
      detail: null,
      projects,
      scope: { kind: "home" },
      sessions,
    });
    expect(homeSummary.members.map((member) => member.repoLabel).sort()).toEqual([
      "Lens",
      "Runtime",
    ]);
  });

  it("falls back to model and explicit no-project labels instead of placeholder fleet rows", () => {
    const summary = buildProjectFleetSummary({
      activeInFlight: false,
      activeSessionMeta: null,
      detail: null,
      projects: [],
      scope: { kind: "home" },
      sessions: [
        session({
          id: "session-abc123",
          title: "",
          provider: "opencode-go:deepseek-v4-pro",
          project_id: null,
        }),
      ],
    });

    expect(summary.members[0]).toMatchObject({
      agentLabel: "deepseek-v4-pro",
      contextLabel: "No project · deepseek-v4-pro",
      profileLabel: "deepseek-v4-pro",
      repoLabel: "No project",
      statusLabel: "idle",
    });
  });
});

function session(input: Partial<SessionMeta>): SessionMeta {
  return {
    id: input.id ?? "session",
    title: input.title ?? input.id ?? "Session",
    provider: input.provider ?? "test",
    scaffolds: input.scaffolds ?? [],
    created_at: input.created_at ?? 0,
    updated_at: input.updated_at ?? 0,
    project_id: input.project_id ?? null,
    is_current: input.is_current ?? false,
    ...input,
  };
}

function project(id: string, name: string): ProjectMeta {
  return {
    id,
    name,
    created_at: 0,
    updated_at: 0,
    session_count: 0,
  };
}

function projectDetail(projectId: string, sessions: SessionMeta[]): ProjectDetail {
  return {
    project: {
      id: projectId,
      name: "Project",
      description: "",
      status: "active",
      created_at: 0,
      updated_at: 0,
      purpose: "",
      instructions: "",
      trust_policy: {
        default_resource_trust: "trusted",
        allow_cross_resource_file_ops: false,
        allow_shell_in_trusted_repos: true,
        allow_network_connectors: false,
        require_review_for_external_write: true,
      },
      metadata: {},
    },
    resources: [
      {
        id: "repo-1",
        project_id: projectId,
        kind: "repo",
        label: "Lens repo",
        uri: "file:///repo",
        path: "/repo",
        role: "primary",
        trust_level: "trusted",
        created_at: 0,
        updated_at: 0,
        metadata: {},
      },
    ],
    resource_relations: [],
    runtime_links: [],
    work_links: [],
    sessions,
  };
}
