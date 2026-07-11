// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
    expect(
      projectThreads(threads, [
        runtimeLink("nexus-thread", "older"),
        runtimeLink("nexus-thread", "newer"),
        runtimeLink("session", "other"),
      ]).map((thread) => thread.name),
    ).toEqual(["newer", "older"]);
  });

  it("omits real threads without an authoritative nexus-thread runtime link", () => {
    render(
      <ProjectNexusIntegrationView
        ui={fakeUi()}
        mode="summary"
        projectId="project-7"
        runtimeLinks={[runtimeLink("nexus-thread", "thread-one")]}
        selectedId={null}
        onSelect={() => undefined}
      />,
    );

    expect(screen.getByText("thread-one")).toBeTruthy();
    expect(screen.queryByText("unlinked-thread")).toBeNull();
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
        runtimeLinks={[runtimeLink("nexus-thread", "thread-one")]}
        selectedId={null}
        onSelect={() => undefined}
      />,
    );
    expect(screen.getByRole("button", { name: "thread-one" })).toBeTruthy();
    expect(screen.queryByText("message body")).toBeNull();

    rerender(
      <ProjectNexusIntegrationView
        ui={ui}
        mode="expanded"
        projectId="project-7"
        runtimeLinks={[runtimeLink("nexus-thread", "thread-one")]}
        selectedId="thread-one"
        onSelect={() => undefined}
      />,
    );
    expect(
      screen.getByRole("button", { name: "thread-one1" }),
    ).toBeTruthy();
    await waitFor(() => expect(screen.getByText("message body")).toBeTruthy());
  });

  it.each([null, "missing-thread"])(
    "syncs derived selection through onSelect when selectedId is %s",
    async (selectedId) => {
      const onSelect = vi.fn();
      render(
        <ProjectNexusIntegrationView
          ui={fakeUi()}
          mode="summary"
          projectId="project-7"
          runtimeLinks={[runtimeLink("nexus-thread", "thread-one")]}
          selectedId={selectedId}
          onSelect={onSelect}
        />,
      );

      await waitFor(() => expect(onSelect).toHaveBeenCalledWith("thread-one"));
    },
  );

  it("reloads an expanded conversation when its store revision changes", async () => {
    const harness = mutableUi();
    render(
      <ProjectNexusIntegrationView
        ui={harness.ui}
        mode="expanded"
        projectId="project-7"
        runtimeLinks={[runtimeLink("nexus-thread", "thread-one")]}
        selectedId="thread-one"
        onSelect={() => undefined}
      />,
    );
    await waitFor(() =>
      expect(harness.ui.conversationRows).toHaveBeenCalledTimes(1),
    );

    act(() => harness.bumpConversation("thread:thread-one"));

    await waitFor(() =>
      expect(harness.ui.conversationRows).toHaveBeenCalledTimes(2),
    );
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
    threads: [
      { name: "thread-one", members: ["agent"], lastAt: 9 },
      { name: "unlinked-thread", members: [], lastAt: 10 },
    ],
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
    conversationRows: vi.fn(async () => [message("m1", "message body")]),
  };
}

function mutableUi() {
  const base = fakeUi();
  let snapshot = base.store.getSnapshot();
  const listeners = new Set<() => void>();
  const ui: ProjectNexusUi = {
    ...base,
    store: {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      refresh: async () => undefined,
    },
  };
  return {
    ui,
    bumpConversation(key: string) {
      snapshot = {
        ...snapshot,
        conversationRevisions: {
          ...snapshot.conversationRevisions,
          [key]: (snapshot.conversationRevisions[key] ?? 0) + 1,
        },
      };
      listeners.forEach((listener) => listener());
    },
  };
}

function runtimeLink(kind: string, target_id: string) {
  return {
    id: `link-${target_id}`,
    project_id: "project-7",
    kind,
    target_id,
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: {},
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
