import { describe, expect, it } from "vitest";
import type { SessionEvent } from "@/lib/sessionEvents";
import { USER_MESSAGE } from "@/lib/protocol";
import type {
  ProjectDetail,
  ProjectMeta,
  ProjectResource,
} from "@/runtime/types/projects";
import type { SessionMeta } from "@/runtime/types/sessions";
import { buildFleetActivityBuckets } from "./projectFleetActivity";

describe("project dashboard fleet activity", () => {
  it("buckets home activity by session project", () => {
    const buckets = buildFleetActivityBuckets({
      events: [
        event({ session_id: "s1", timestamp_ms: 900 }),
        event({ session_id: "s2", timestamp_ms: 950 }),
        event({ session_id: "loose", timestamp_ms: 990 }),
      ],
      now: 1_000,
      projects: [
        project({ id: "p1", name: "Lens" }),
        project({ id: "p2", name: "Runtime" }),
      ],
      scope: { kind: "home" },
      sessions: [
        session({ id: "s1", project_id: "p1" }),
        session({ id: "s2", project_id: "p1" }),
      ],
      detail: null,
    });

    expect(buckets.map((bucket) => [bucket.id, bucket.count])).toEqual([
      ["p1", 2],
      ["unassigned", 1],
    ]);
  });

  it("buckets project activity by repo hints", () => {
    const detail = projectDetail([
      repo({ id: "r1", label: "Lens repo", path: "/work/lens" }),
      repo({ id: "r2", label: "Runtime repo", path: "/work/runtime" }),
    ]);
    const buckets = buildFleetActivityBuckets({
      detail,
      events: [
        event({ payload: { cwd: "/work/lens/src" }, timestamp_ms: 900 }),
        event({ payload: { resource_id: "r2" }, timestamp_ms: 950 }),
        event({ payload: {}, timestamp_ms: 980 }),
      ],
      now: 1_000,
      projects: [],
      scope: { kind: "project", projectId: "p1" },
      sessions: detail.sessions,
    });

    expect(buckets.map((bucket) => [bucket.id, bucket.count])).toEqual([
      ["r1", 1],
      ["r2", 1],
      ["unscoped", 1],
    ]);
  });

  it("ignores events outside the daily window", () => {
    const buckets = buildFleetActivityBuckets({
      detail: null,
      events: [event({ timestamp_ms: 1 })],
      now: 24 * 60 * 60 * 1000 + 2,
      projects: [project({ id: "p1", name: "Lens" })],
      scope: { kind: "home" },
      sessions: [session({ id: "s1", project_id: "p1" })],
    });

    expect(buckets).toEqual([]);
  });
});

function event(input: Partial<SessionEvent> = {}): SessionEvent {
  return {
    event_id: input.event_id ?? "event-1",
    kind: input.kind ?? USER_MESSAGE,
    payload: input.payload ?? {},
    session_id: input.session_id ?? "s1",
    timestamp_ms: input.timestamp_ms ?? 100,
    ...input,
  };
}

function project(overrides: Partial<ProjectMeta>): ProjectMeta {
  return {
    id: "p1",
    name: "Project",
    session_count: 0,
    updated_at: 0,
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
    project_id: "p1",
    is_current: false,
    ...overrides,
  };
}

function repo(overrides: Partial<ProjectResource>): ProjectResource {
  return {
    id: "repo",
    project_id: "p1",
    kind: "repo",
    label: "Repo",
    uri: "",
    path: null,
    role: "primary",
    trust_level: "trusted",
    created_at: 0,
    updated_at: 0,
    metadata: {},
    ...overrides,
  };
}

function projectDetail(resources: ProjectResource[]): ProjectDetail {
  return {
    project: {
      id: "p1",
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
    resources,
    resource_relations: [],
    runtime_links: [],
    work_links: [],
    sessions: [session({ id: "s1" })],
  };
}
