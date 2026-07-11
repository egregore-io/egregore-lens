// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { NexusSnapshot } from "./store";
import type { NexusThread } from "./model";
import {
  ProjectNexusIntegrationView,
  createProjectNexusIntegrationBinding,
  dedupeProjectThreadMessages,
  projectThreads,
  type ProjectNexusUi,
} from "./ProjectNexusIntegration";

afterEach(cleanup);

describe("Nexus project integration", () => {
  it("filters and sorts threads linked to the selected project", () => {
    const threads: NexusThread[] = [
      { name: "older", members: [], lastAt: 2 },
      { name: "other", members: [], lastAt: 10 },
      { name: "newer", members: [], lastAt: 8 },
    ];
    const mapping: Record<string, string> = {
      older: "project-7",
      newer: "project-7",
      other: "project-8",
    };

    expect(
      projectThreads(threads, "project-7", (name) => mapping[name] ?? null).map(
        (thread) => thread.name,
      ),
    ).toEqual(["newer", "older"]);
  });

  it("deduplicates message redelivery by canonical row key", () => {
    expect(
      dedupeProjectThreadMessages([
        message("m1", "first"),
        message("m1", "duplicate"),
        message("m2", "second"),
      ]).map((row) => row.body),
    ).toEqual(["first", "second"]);
  });

  it("renders title-only summary and selected conversation when expanded", async () => {
    const ui = fakeUi();
    const { rerender } = render(
      <ProjectNexusIntegrationView
        ui={ui}
        mode="summary"
        projectId="project-7"
        selectedId={null}
        onSelect={() => undefined}
      />,
    );
    expect(screen.getByText("thread-one")).toBeTruthy();
    expect(screen.queryByText("message body")).toBeNull();

    rerender(
      <ProjectNexusIntegrationView
        ui={ui}
        mode="expanded"
        projectId="project-7"
        selectedId="thread-one"
        onSelect={() => undefined}
      />,
    );
    await waitFor(() => expect(screen.getByText("message body")).toBeTruthy());
  });

  it("returns canonical navigation and session provenance", () => {
    const ui = fakeUi();
    const binding = createProjectNexusIntegrationBinding(ui);

    expect(
      binding.open({ projectId: "project-7", selectedId: "thread-one" }),
    ).toEqual({
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      params: { mode: "thread", target: "thread-one", projectId: "project-7" },
    });
    expect([...binding.sessionProvenance!(["s1", "s2"])]).toEqual(["s1"]);
  });
});

function fakeUi(): ProjectNexusUi {
  const snapshot: NexusSnapshot = {
    status: { configured: true, connected: true },
    threads: [{ name: "thread-one", members: ["agent"], lastAt: 9 }],
    members: [
      {
        name: "agent",
        sessionId: "s1",
        agent: "codex",
        role: null,
        presence: "online",
        currentWork: null,
      },
    ],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
  };
  return {
    store: {
      getSnapshot: () => snapshot,
      subscribe: () => () => undefined,
      refresh: async () => undefined,
    },
    projectForThread: () => "project-7",
    conversationRows: async () => [message("m1", "message body")],
  };
}

function message(key: string, body: string) {
  return {
    key,
    author: "agent",
    authorKind: "codex",
    sessionId: "s1",
    mine: false,
    when: 1,
    summary: null,
    body,
    presence: "online",
    currentWork: null,
    model: "gpt",
    replies: [],
  };
}
