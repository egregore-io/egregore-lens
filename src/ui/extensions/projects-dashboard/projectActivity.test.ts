import { describe, expect, it } from "vitest";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { SESSION_CREATED, TOOL_START, USER_MESSAGE } from "@/lib/protocol";
import type { SessionEvent } from "@/lib/sessionEvents";
import {
  activityEventMatchesScope,
  activityItemFromSessionEvent,
  loadBusActivityBackfill,
  mergeActivityItems,
} from "./projectActivity";
import type { ProjectDetail } from "@/runtime/types/projects";

describe("project dashboard activity", () => {
  it("summarizes session events for dashboard rows", () => {
    const item = activityItemFromSessionEvent(
      event({
        kind: TOOL_START,
        payload: { tool_name: "shell", content: "npm run build" },
      }),
    );

    expect(item.label).toBe("Started shell");
    expect(item.detail).toBe("npm run build");
  });

  it("uses session-created payload metadata so activity rows carry signal", () => {
    const item = activityItemFromSessionEvent(
      event({
        kind: SESSION_CREATED,
        payload: {
          profile_name: "DS Pro Streaming",
          project_name: "Egregore",
          provider: "opencode-go:deepseek-v4-pro",
          title: "Release hardening",
        },
      }),
    );

    expect(item.label).toBe("Created Release hardening");
    expect(item.detail).toBe("Egregore · DS Pro Streaming · deepseek-v4-pro");
  });

  it("filters live events to a project scope", () => {
    const sessionIds = new Set(["project-session"]);

    expect(
      activityEventMatchesScope({
        event: event({ session_id: "project-session" }),
        projectId: "p1",
        sessionIds,
      }),
    ).toBe(true);
    expect(
      activityEventMatchesScope({
        event: event({ session_id: "other", payload: { project_id: "p1" } }),
        projectId: "p1",
        sessionIds,
      }),
    ).toBe(true);
    expect(
      activityEventMatchesScope({
        event: event({ session_id: "other" }),
        projectId: "p1",
        sessionIds,
      }),
    ).toBe(false);
  });

  it("backfills persisted events from project sessions", async () => {
    const runtime = createTestRuntime({
      sessions: {
        ...createTestRuntime().sessions,
        async listEvents(sessionId: string) {
          return {
            events: [
              event({
                event_id: `${sessionId}-old`,
                session_id: sessionId,
                timestamp_ms: 10,
              }),
            ],
          };
        },
      },
    });

    const items = await loadBusActivityBackfill({
      detail: projectDetail(["s1", "s2"]),
      runtime,
      scope: { kind: "project", projectId: "p1" },
    });

    expect(items.map((item) => item.sessionId).sort()).toEqual(["s1", "s2"]);
  });

  it("merges live events by id and keeps newest first", () => {
    const older = activityItemFromSessionEvent(
      event({ event_id: "same", timestamp_ms: 1 }),
    );
    const newer = activityItemFromSessionEvent(
      event({ event_id: "new", timestamp_ms: 2 }),
    );

    expect(mergeActivityItems([older], newer).map((item) => item.id)).toEqual([
      "new",
      "same",
    ]);
    expect(mergeActivityItems([older], older).map((item) => item.id)).toEqual([
      "same",
    ]);
  });
});

function event(input: Partial<SessionEvent> = {}): SessionEvent {
  return {
    event_id: input.event_id ?? "event-1",
    kind: input.kind ?? USER_MESSAGE,
    payload: input.payload ?? { content: "hello" },
    session_id: input.session_id ?? "session-1",
    timestamp_ms: input.timestamp_ms ?? 100,
    ...input,
  };
}

function projectDetail(sessionIds: string[]): ProjectDetail {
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
    resources: [],
    resource_relations: [],
    runtime_links: [],
    work_links: [],
    sessions: sessionIds.map((id, index) => ({
      id,
      title: id,
      provider: "test",
      scaffolds: [],
      created_at: index,
      updated_at: index,
      project_id: "p1",
      is_current: false,
    })),
  };
}
