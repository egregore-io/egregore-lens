import { describe, expect, it } from "vitest";
import {
  buildProjectFleetLinkMembers,
  buildProjectFleetSummary,
  type ProjectFleetProvider,
} from "./projectFleet";
import type { ProjectFleetLinkRow } from "@/ports";
import type { ProjectDetail, ProjectMeta, ProjectRuntimeLink } from "@/runtime/types/projects";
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
    expect(
      homeSummary.members
        .map((member) => (member.kind === "session" ? member.repoLabel : null))
        .sort(),
    ).toEqual([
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

describe("project fleet: provider-linked members", () => {
  it("contains a throwing or over-bound detailMark to its own row", () => {
    const mark = { id: "codex", label: "Codex, online", tooltip: "Online", emphasis: "normal" } as const;
    const throwing = {
      linkId: "l1", label: "alpha", state: "online", detail: "codex",
      get detailMark(): never { throw new Error("broken mark"); },
    } as unknown as ProjectFleetLinkRow;
    const members = buildProjectFleetLinkMembers({
      projectId: "p1",
      links: [
        link("l1"),
        link("l2", { target_id: "a_two" }),
        link("l3", { target_id: "a_three" }),
        link("o1", { kind: "other-agent", target_id: "a_other" }),
      ],
      providers: [
        provider([
          throwing,
          { linkId: "l2", label: "bo", state: "online", detail: "codex", detailMark: { ...mark, id: "x".repeat(1024 * 1024) } },
          { linkId: "l3", label: "cy", state: "online", detail: "codex", detailMark: mark },
        ]),
        {
          extensionId: "lens.other",
          integrationId: "action-board",
          providerTitle: "Other",
          declaration: { kinds: ["other-agent"], label: "Other agent" },
          rows: [{ linkId: "o1", label: "ot", state: "offline", detail: "x", detailMark: mark }],
        },
      ],
    });
    const byLink = new Map(members.map((member) => [member.linkId, member]));
    expect(members).toHaveLength(4);
    for (const id of ["l1", "l2"]) {
      expect(byLink.get(id)).not.toHaveProperty("detailMark");
      expect(byLink.get(id)?.detail).toBe("codex");
      expect(byLink.get(id)?.live).toBe(true);
    }
    expect(byLink.get("l3")?.detailMark).toEqual(mark);
    expect(byLink.get("o1")?.detailMark).toEqual(mark);
  });

  it("admits a detail mark validated once and drops a malformed one on its own", () => {
    const mark = { id: "codex", label: "Codex, online", tooltip: "Online", emphasis: "normal" } as const;
    const members = buildProjectFleetLinkMembers({
      projectId: "p1",
      links: [link("l1"), link("l2", { target_id: "a_two" }), link("l3", { target_id: "a_three" })],
      providers: [provider([
        { linkId: "l1", label: "alpha", state: "online", detail: "codex", detailMark: mark },
        { linkId: "l2", label: "bo", state: "online", detail: "codex", detailMark: { ...mark, label: "l".repeat(81) } as never },
        { linkId: "l3", label: "cy", state: "online", detail: "codex", detailMark: { ...mark, onClick: "x" } as never },
      ])],
    });
    const byLink = new Map(members.map((member) => [member.linkId, member]));
    expect(byLink.get("l1")?.detailMark).toEqual(mark);
    expect(Object.isFrozen(byLink.get("l1")?.detailMark)).toBe(true);
    for (const id of ["l2", "l3"]) {
      expect(byLink.get(id)).not.toHaveProperty("detailMark");
      expect(byLink.get(id)?.detail).toBe("codex");
    }
  });

  it("lists a trusted-path (unstamped) linked agent with the provider's live row", () => {
    const members = buildProjectFleetLinkMembers({
      projectId: "p1",
      links: [link("l1", { provider_id: null, integration_id: null })],
      providers: [provider([{ linkId: "l1", label: "alpha", state: "online", detail: "reviewing" }])],
    });
    expect(members).toEqual([
      {
        kind: "link",
        id: "link:lens.provider:nexus:l1",
        linkId: "l1",
        extensionId: "lens.provider",
        integrationId: "nexus",
        label: "alpha",
        kindLabel: "Linked agent",
        providerTitle: "Provider",
        state: "online",
        statusLabel: "online",
        detail: "reviewing",
        live: true,
        openable: true,
      },
    ]);
  });

  it("keeps two agents with the same name as distinct rows", () => {
    const members = buildProjectFleetLinkMembers({
      projectId: "p1",
      links: [link("l1"), link("l2", { target_id: "a_two" })],
      providers: [
        provider([
          { linkId: "l1", label: "alpha", state: "online" },
          { linkId: "l2", label: "alpha", state: "offline" },
        ]),
      ],
    });
    expect(members.map((member) => [member.linkId, member.label, member.state])).toEqual([
      ["l1", "alpha", "online"],
      ["l2", "alpha", "offline"],
    ]);
  });

  it("ignores provider rows for another project's or an unknown link id", () => {
    const members = buildProjectFleetLinkMembers({
      projectId: "p1",
      links: [link("l1"), link("other", { project_id: "p2" })],
      providers: [
        provider([
          { linkId: "other", label: "intruder", state: "online" },
          { linkId: "made-up", label: "ghost", state: "online" },
          { linkId: "l1", label: "alpha", state: "online" },
        ]),
      ],
    });
    expect(members.map((member) => member.linkId)).toEqual(["l1"]);
    expect(members.map((member) => member.label)).toEqual(["alpha"]);
  });

  it("never lists a link kind the provider did not declare (threads are not agents)", () => {
    const members = buildProjectFleetLinkMembers({
      projectId: "p1",
      links: [link("thread", { kind: "provider-thread" }), link("l1")],
      providers: [
        provider([
          { linkId: "thread", label: "ops", state: "online" },
          { linkId: "l1", label: "alpha", state: "online" },
        ]),
      ],
    });
    expect(members.map((member) => member.linkId)).toEqual(["l1"]);
  });

  it("falls back to the stored label, provider title and unavailable when the provider cannot project", () => {
    const members = buildProjectFleetLinkMembers({
      projectId: "p1",
      links: [link("l1", { metadata: { label: "alpha" } }), link("l2", { metadata: {} })],
      providers: [provider(null)],
    });
    expect(
      members.map(({ label, state, statusLabel, live, openable }) => ({
        label,
        state,
        statusLabel,
        live,
        openable,
      })),
    ).toEqual([
      { label: "alpha", state: "unavailable", statusLabel: "Provider unavailable", live: false, openable: true },
      { label: "Linked agent", state: "unavailable", statusLabel: "Provider unavailable", live: false, openable: true },
    ]);
  });

  it("marks a null-source link unresolved whatever the provider says, and never opens it", () => {
    const [member] = buildProjectFleetLinkMembers({
      projectId: "p1",
      links: [link("l1", { source: null, metadata: { label: "alpha" } })],
      providers: [provider([{ linkId: "l1", label: "alpha", state: "online" }])],
    });
    expect(member).toMatchObject({ state: "unresolved", live: false, openable: false, label: "alpha" });
  });

  it("reads an unknown provider state as unavailable and an unreported link as not live", () => {
    const members = buildProjectFleetLinkMembers({
      projectId: "p1",
      links: [link("l1"), link("l2")],
      providers: [provider([{ linkId: "l1", label: "alpha", state: "working" as ProjectFleetLinkRow["state"] }])],
    });
    expect(members.find((member) => member.linkId === "l1")).toMatchObject({ state: "unavailable", live: true });
    expect(members.find((member) => member.linkId === "l2")).toMatchObject({
      state: "unavailable",
      live: false,
      detail: null,
      statusLabel: "Provider unavailable",
    });
  });

  it("lists linked members after native sessions and never counts them as running or idle", () => {
    const linkMembers = buildProjectFleetLinkMembers({
      projectId: "p1",
      links: [link("l1"), link("l2")],
      providers: [
        provider([
          { linkId: "l1", label: "alpha", state: "online" },
          { linkId: "l2", label: "bo", state: "offline" },
        ]),
      ],
    });
    const summary = buildProjectFleetSummary({
      activeInFlight: false,
      activeSessionMeta: null,
      detail: projectDetail("p1", []),
      linkMembers,
      projects: [],
      scope: { kind: "project", projectId: "p1" },
      sessions: [
        session({ id: "run", is_running: true, project_id: "p1" }),
        session({ id: "idle", project_id: "p1" }),
      ],
    });
    expect(summary.members.map((member) => [member.kind, member.id])).toEqual([
      ["session", "run"],
      ["session", "idle"],
      ["link", "link:lens.provider:nexus:l1"],
      ["link", "link:lens.provider:nexus:l2"],
    ]);
    expect(summary.runningCount).toBe(1);
    expect(summary.idleCount).toBe(1);
    expect(summary.linkedCount).toBe(2);
  });
});

function provider(rows: readonly ProjectFleetLinkRow[] | null): ProjectFleetProvider {
  return {
    extensionId: "lens.provider",
    integrationId: "nexus",
    providerTitle: "Provider",
    declaration: { kinds: ["provider-agent"], label: "Linked agent" },
    rows,
  };
}

function link(id: string, overrides: Partial<ProjectRuntimeLink> = {}): ProjectRuntimeLink {
  return {
    id,
    project_id: "p1",
    kind: "provider-agent",
    source: "locator",
    target_id: `a_${id}`,
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: {},
    provider_id: "lens.provider",
    integration_id: "nexus",
    ...overrides,
  };
}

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

it("admits bounded work text only for a live online link; a broken description cannot hide its row", () => {
  const links = [link("busy"), link("off"), link("broken")];
  const rows: ProjectFleetLinkRow[] = [
    { linkId: "busy", state: "online", label: "Alpha", currentWork: "x".repeat(600) },
    { linkId: "off", state: "offline", label: "Bravo", currentWork: "old turn" },
    { linkId: "broken", state: "online", label: "Cy", get currentWork(): string { throw new Error("failed"); } },
  ];
  const members = buildProjectFleetLinkMembers({ links, providers: [provider(rows)], projectId: "p1" });
  expect(members.find(m => m.linkId === "busy")?.currentWork).toBe("x".repeat(128));
  expect(members.find(m => m.linkId === "off")?.currentWork).toBeUndefined();
  expect(members.find(m => m.linkId === "broken")?.label).toBe("Cy");
});
