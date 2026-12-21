// @vitest-environment jsdom
// The rail rows draw the tracker's marks: a small count pill or a dot, an
// accessible name such as "3 unread", details on hover only, and nothing at
// all for a conversation whose unread state is not known.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "./store";
import type { NexusMember, NexusStatus } from "./model";
import type { ProjectIntegrationRuntimeLink } from "./plugin-api";
import { ProjectNexusIntegrationView, type ProjectNexusUi } from "./ProjectNexusIntegration";
import type { RailConversation, RailUnreadMark } from "./railUnread";

afterEach(() => cleanup());

const GATEWAY = "http://127.0.0.1:7777";

function snapshot(): NexusSnapshot {
  return {
    status: {
      configured: true, connected: true, gatewayUrl: GATEWAY, writeAuthenticated: true,
      localOperatorName: "Human Supervisor", localOperatorProject: "default",
    } as NexusStatus,
    threads: [
      { name: "Nexus", members: ["Human Supervisor", "planner"], lastAt: 9 },
      { name: "nexus-team", members: ["Human Supervisor"], lastAt: 10 },
      { name: "quiet", members: [], lastAt: 1 },
    ],
    members: [
      { name: "planner", agentId: "a_planner", sessionId: "s_1", agent: "claude", presence: "online" },
      { name: "auditor", agentId: "a_auditor", sessionId: "s_2", agent: "codex", presence: "online" },
    ] as NexusMember[],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    sourceEpoch: 1,
  };
}

function link(kind: string, target: string): ProjectIntegrationRuntimeLink {
  return {
    id: `link-${target}`, project_id: "project-7", kind, source: GATEWAY, target_id: target,
    role: "related", created_at: 1, updated_at: 1, metadata: { label: target },
    provider_id: "lens.nexus", integration_id: "nexus",
  };
}

function fakeTracker(marks: Record<string, RailUnreadMark>) {
  const listeners = new Set<() => void>();
  let version = 0;
  const current = { ...marks };
  const key = (conversation: RailConversation) =>
    conversation.kind === "thread" ? `thread:${conversation.name}` : `agent:${conversation.agentId}:${conversation.sessionId}`;
  return {
    track: vi.fn((_gateway: string, _conversations: readonly RailConversation[]) => () => undefined),
    mark: vi.fn((gateway: string, conversation: RailConversation) =>
      gateway === GATEWAY ? current[key(conversation)] ?? null : null),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getVersion: () => version,
    looking: () => () => undefined,
    seen: () => undefined,
    set(next: Record<string, RailUnreadMark | null>) {
      for (const [name, mark] of Object.entries(next)) {
        if (mark) current[name] = mark;
        else delete current[name];
      }
      version += 1;
      for (const listener of listeners) listener();
    },
  };
}

function ui(tracker: ReturnType<typeof fakeTracker>): ProjectNexusUi {
  const value = snapshot();
  return {
    store: { getSnapshot: () => value, subscribe: () => () => undefined, refresh: async () => undefined },
    conversationRows: async () => [],
    unread: tracker,
  } as unknown as ProjectNexusUi;
}

function renderRail(tracker: ReturnType<typeof fakeTracker>) {
  return render(
    <ProjectNexusIntegrationView
      ui={ui(tracker)} mode="summary" projectId="project-7"
      runtimeLinks={[
        link("nexus-thread", "Nexus"), link("nexus-thread", "nexus-team"), link("nexus-thread", "quiet"),
        link("nexus-agent", "a_planner"), link("nexus-agent", "a_auditor"),
      ]}
      selectedId={null} onSelect={() => undefined}
    />,
  );
}

describe("rail unread marks", () => {
  it("tracks exactly the resolved linked channels and agents on their Gateway", () => {
    const tracker = fakeTracker({});
    renderRail(tracker);
    expect(tracker.track).toHaveBeenCalledWith(GATEWAY, [
      { kind: "thread", name: "Nexus" },
      { kind: "thread", name: "nexus-team" },
      { kind: "thread", name: "quiet" },
      { kind: "agent", agentId: "a_planner", sessionId: "s_1" },
      { kind: "agent", agentId: "a_auditor", sessionId: "s_2" },
    ]);
  });

  it("shows a count pill, a dot, or nothing, named for assistive tech and detailed on hover", () => {
    const tracker = fakeTracker({
      "thread:Nexus": { kind: "count", count: 3 },
      "thread:nexus-team": { kind: "dot", atLeast: 50 },
      "agent:a_planner:s_1": { kind: "dot", atLeast: null },
    });
    renderRail(tracker);
    const nexus = screen.getByRole("button", { name: /^#Nexus,/ });
    expect(nexus.getAttribute("aria-label")).toContain("3 unread");
    const pill = nexus.querySelector(".nx-project-unread")!;
    expect(pill.getAttribute("data-kind")).toBe("count");
    expect(pill.textContent).toBe("3");
    expect(pill.getAttribute("aria-hidden")).toBe("true");
    expect(nexus.getAttribute("title")).toContain("3 unread messages");

    const team = screen.getByRole("button", { name: /^#nexus-team,/ });
    expect(team.getAttribute("aria-label")).toContain("unread");
    expect(team.querySelector(".nx-project-unread")!.getAttribute("data-kind")).toBe("dot");
    expect(team.querySelector(".nx-project-unread")!.textContent).toBe("");
    expect(team.getAttribute("title")).toContain("At least 50 unread messages");

    const agentButton = screen.getByRole("button", { name: /^planner,/ });
    expect(agentButton.querySelector(".nx-project-unread")!.getAttribute("data-kind")).toBe("dot");
    expect(agentButton.getAttribute("aria-label")).toContain("unread");
    // An agent row's hover is its details card; the mark carries the detail.
    expect(agentButton.querySelector(".nx-project-unread")!.getAttribute("title")).toContain("New messages");

    for (const name of [/^#quiet,/, /^auditor,/]) {
      const row = screen.getByRole("button", { name });
      expect(row.querySelector(".nx-project-unread")).toBeNull();
      expect(row.getAttribute("aria-label")).not.toContain("unread");
    }
    expect(document.body.textContent).not.toMatch(/thread/i);
  });

  it("redraws when the tracker changes, and a cleared mark leaves nothing behind", () => {
    const tracker = fakeTracker({ "thread:Nexus": { kind: "count", count: 2 } });
    renderRail(tracker);
    expect(screen.getByRole("button", { name: /^#Nexus,/ }).querySelector(".nx-project-unread")).not.toBeNull();
    act(() => tracker.set({ "thread:Nexus": null, "agent:a_auditor:s_2": { kind: "count", count: 1 } }));
    expect(screen.getByRole("button", { name: /^#Nexus,/ }).querySelector(".nx-project-unread")).toBeNull();
    expect(screen.getByRole("button", { name: /^auditor,/ }).getAttribute("aria-label")).toContain("1 unread");
  });

  it("draws no mark and tracks nothing when the plugin has no tracker", () => {
    const value = snapshot();
    render(
      <ProjectNexusIntegrationView
        ui={{ store: { getSnapshot: () => value, subscribe: () => () => undefined, refresh: async () => undefined },
          conversationRows: async () => [] }}
        mode="summary" projectId="project-7" runtimeLinks={[link("nexus-thread", "Nexus")]}
        selectedId={null} onSelect={() => undefined}
      />,
    );
    expect(document.querySelector(".nx-project-unread")).toBeNull();
  });
});
