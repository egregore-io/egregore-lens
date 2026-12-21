// @vitest-environment jsdom
// Peeks paint instantly from cache on frame 0, then refresh in background
// without relaxing security, project, runtime-visit, or plugin-revocation fences.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  registerBuiltinPeekOwner,
  resetPeekProtocolForTests,
  unregisterPluginPeeks,
  type PeekView,
  type PeekVisit,
} from "../peekProtocol";
import {
  registerScopedReferenceKind,
  type AgentPeekLiveState,
  type AgentPeekSession,
} from "../references";
import { resetReferenceDataForTests } from "./referenceData";
import PeekCard from "./peekCards";
import { ProtocolPeekCard } from "./ProtocolPeekCard";
import type { DiscussionReference } from "./discussionReference";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeVisit(view: PeekView): PeekVisit {
  return {
    read: () => view,
    subscribe: () => () => undefined,
    run: async () => undefined,
    dispose: () => undefined,
  };
}

const disposers: Array<() => void> = [];

beforeEach(() => {
  resetReferenceDataForTests();
  resetPeekProtocolForTests();
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  cleanup();
  resetReferenceDataForTests();
  resetPeekProtocolForTests();
  await act(async () => undefined);
});

describe("cache-first peeks with background refresh", () => {
  it("FilePeekCard paints cached automatic preview on frame 0 while refreshing, and isolates other projects", async () => {
    const path = "/home/u/proj/src/app.ts";
    let version = 1;
    let pendingRead: ReturnType<typeof deferred<unknown>> | null = null;
    const readFile = vi.fn(
      async (p: string, _cwd?: string | null, maxBytes?: number | null, _v?: string | null, _exp?: string | null, project?: string | null) => {
        if (pendingRead && maxBytes !== 0) {
          return pendingRead.promise;
        }
        return {
          automatic_preview: project === "p1",
          path: p,
          contents: `const version = ${version};\n`,
          lines: 1,
          tokens: 0,
          size_bytes: 20 + version,
          binary: false,
        };
      },
    );

    installLensRuntime(createTestRuntime({ workspace: { readFile } } as never));

    // First open populates the automatic preview cache.
    const first = render(
      <PeekCard
        target={{ kind: "file", path, projectId: "p1" }}
        actions={{}}
        expanded={false}
        onExpand={() => undefined}
      />,
    );
    await screen.findByText("const version = 1;");
    first.unmount();

    // Second open with pending refresh paints cached content on frame 0 (no loading flash).
    version = 2;
    pendingRead = deferred();
    const second = render(
      <PeekCard
        target={{ kind: "file", path, projectId: "p1" }}
        actions={{}}
        expanded={false}
        onExpand={() => undefined}
      />,
    );
    expect(second.container.querySelector(".lens-peek-loading")).toBeNull();
    expect(screen.getByText("const version = 1;")).toBeTruthy();

    // Background refresh updates the preview cleanly.
    await act(async () => {
      pendingRead!.resolve({
        automatic_preview: true,
        path,
        contents: "const version = 2;\n",
        lines: 1,
        tokens: 0,
        size_bytes: 22,
        binary: false,
      });
    });
    await screen.findByText("const version = 2;");
    second.unmount();

    // Another project MUST NOT inherit p1's cached preview.
    pendingRead = null;
    const otherProject = render(
      <PeekCard
        target={{ kind: "file", path, projectId: "p2" }}
        actions={{}}
        expanded={false}
        onExpand={() => undefined}
      />,
    );
    expect(otherProject.container.textContent).not.toContain("const version = 2;");
    await screen.findByText("22 B");
    expect(otherProject.container.textContent).not.toContain("const version = 2;");
  });

  it("TicketPeek paints cached ticket, manual latest update, and comment count on frame 0 and refreshes count", async () => {
    const task = {
      id: "task-1826",
      ref: "T-1826",
      title: "Peeks paint instantly from cache",
      description: "Cache-first peeks.",
      status: "in_progress",
      assignee: { type: "profile", id: "verifier" },
      project: "Lens",
      egregoreProjectId: "p1",
      updatedAt: 1_700_000_000_000,
      updateCount: 2,
      latestUpdate: {
        id: "u-auto",
        kind: "status",
        body: "Moved to in progress",
        author: "verifier",
        auto: true,
        createdAt: 1_700_000_000_000,
      },
    };
    const lookupRef = vi.fn(async () => ({ ref: "T-1826", kind: "task", task }));
    const listUpdates = vi.fn(async () => ({
      updates: [
        {
          id: "u-manual",
          kind: "note",
          body: "Manual benchmark note",
          author: "verifier",
          auto: false,
          createdAt: 1_700_000_000_000,
        },
      ],
    }));
    let pendingSummaries: ReturnType<typeof deferred<{ summaries: Array<{ task_id: string; count: number }> }>> | null = null;
    const listTaskSummaries = vi.fn(async () => {
      if (pendingSummaries) return pendingSummaries.promise;
      return { summaries: [{ task_id: "task-1826", count: 3 }] };
    });

    installLensRuntime(
      createTestRuntime({
        projects: { lookupRef },
        actionItems: { listUpdates },
        comments: { listTaskSummaries, listThreads: async () => ({ threads: [], threads_before: null, last_sent: null }) },
      } as never),
    );

    const first = render(
      <PeekCard target={{ kind: "ticket", alias: "T-1826" }} actions={{}} expanded={false} onExpand={() => undefined} />,
    );
    await screen.findByText("Peeks paint instantly from cache");
    await screen.findByText(/Manual benchmark note/);
    await screen.findByRole("button", { name: "Discussion, 3 comments" });
    expect(listUpdates).toHaveBeenCalledTimes(1);
    first.unmount();

    // Re-open with pending comment count refresh: title, latest manual update, AND count 3 paint on frame 0!
    pendingSummaries = deferred();
    const second = render(
      <PeekCard target={{ kind: "ticket", alias: "T-1826" }} actions={{}} expanded={false} onExpand={() => undefined} />,
    );
    expect(second.container.querySelector(".lens-peek-loading")).toBeNull();
    expect(screen.getByText("Peeks paint instantly from cache")).toBeTruthy();
    expect(screen.getByText(/Manual benchmark note/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Discussion, 3 comments" })).toBeTruthy();
    // listUpdates was cached through referenceData and is NOT re-called while fresh.
    expect(listUpdates).toHaveBeenCalledTimes(1);

    // Background summary refresh updates the count cleanly to 4.
    await act(async () => {
      pendingSummaries!.resolve({ summaries: [{ task_id: "task-1826", count: 4 }] });
    });
    await screen.findByRole("button", { name: "Discussion, 4 comments" });
  });

  it("DiscussionPeek paints cached comments and reply state on frame 0, then reflects closed state on refresh", async () => {
    const now = Date.now();
    const entries = [
      {
        id: "e1",
        ref: "TH-99#1",
        number: 1,
        thread_id: "th-99",
        kind: "note",
        body: "First comment",
        created_at: now - 120_000,
        author: { type: "user", id: "host", label: "Host" },
      },
      {
        id: "e2",
        ref: "TH-99#2",
        number: 2,
        thread_id: "th-99",
        kind: "reply",
        body: "Second cached reply",
        created_at: now - 60_000,
        author: { type: "agent", id: "verifier", label: "verifier" },
      },
    ];
    let pendingEntries: ReturnType<typeof deferred<unknown>> | null = null;
    let pendingLookup: ReturnType<typeof deferred<unknown>> | null = null;

    const listEntries = vi.fn(async () => {
      if (pendingEntries) return pendingEntries.promise;
      return { thread_id: "th-99", entries, before: null };
    });
    const lookupRef = vi.fn(async (ref: string) => {
      if (pendingLookup) return pendingLookup.promise;
      if (ref === "TH-99") {
        return {
          ref: "TH-99",
          kind: "comment_thread",
          thread: {
            id: "th-99",
            ref: "TH-99",
            title: "Speed check",
            state: "open",
            closed_reason: null,
            subject_kind: "task",
            subject_key: "task-9",
            subject_ref: "T-9",
            subject: { v: 1, kind: "task", taskId: "task-9" },
          },
        };
      }
      return {
        ref: "T-9",
        kind: "task",
        task: { id: "task-9", ref: "T-9", title: "Task 9", egregoreProjectId: "p1", assignee: null },
      };
    });

    const runtime = createTestRuntime({
      projects: { lookupRef },
      comments: {
        listEntries,
        listThreads: async () => ({ threads: [], threads_before: null, last_sent: null, subject_closed: null }),
        latestEntryId: async () => null,
      },
    } as never);
    installLensRuntime(runtime);

    // Load a real visit-bound DiscussionReference via loadDiscussionReference.
    const { loadDiscussionReference } = await import("./discussionReference");
    const discussion = (await loadDiscussionReference("T-9/TH-99", runtime)) as DiscussionReference;
    expect(discussion).not.toBeNull();

    const first = render(
      <PeekCard target={{ kind: "discussion", discussion }} actions={{}} expanded={false} onExpand={() => undefined} />,
    );
    await screen.findByText("Second cached reply");
    await screen.findByRole("textbox", { name: "Reply to Speed check" });
    first.unmount();

    // Second open while both RPCs are pending paints cached comments & reply field on frame 0.
    pendingEntries = deferred();
    pendingLookup = deferred();
    render(
      <PeekCard target={{ kind: "discussion", discussion }} actions={{}} expanded={false} onExpand={() => undefined} />,
    );
    expect(screen.getByText("Second cached reply")).toBeTruthy();
    expect(screen.getByText("1 reply")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Reply to Speed check" })).toBeTruthy();

    // Background refresh reports thread closed -> reply composer immediately disappears.
    await act(async () => {
      pendingEntries!.resolve({ thread_id: "th-99", entries, before: null });
      pendingLookup!.resolve({
        ref: "TH-99",
        kind: "comment_thread",
        thread: {
          id: "th-99",
          ref: "TH-99",
          title: "Speed check",
          state: "closed",
          closed_reason: "done",
        },
      });
    });
    await screen.findByText("Discussion closed");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("ProtocolPeekCard paints cached validated view on frame 0 with actions disabled, updates live, and evicts on denial or revocation", async () => {
    installLensRuntime(createTestRuntime());
    let nextResolve: ReturnType<typeof deferred<PeekVisit | null>> | null = null;
    const view1: PeekView = {
      header: { title: "Cached Protocol Title" },
      sections: [{ type: "text", text: "Cached body v1" }],
      actions: [{ id: "act-1", label: "Run action" }],
    };
    const view2: PeekView = {
      header: { title: "Fresh Protocol Title" },
      sections: [{ type: "text", text: "Fresh body v2" }],
      actions: [{ id: "act-1", label: "Run action" }],
    };

    registerBuiltinPeekOwner(
      "lens.t1826-proto",
      { id: "item", version: 1, mode: "description" },
      {
        peekProvider: {
          resolve: () => (nextResolve ? nextResolve.promise : Promise.resolve(makeVisit(view1))),
        },
      },
    );

    const first = render(
      <ProtocolPeekCard
        target={{ plugin: "lens.t1826-proto", kind: "item", id: "x-1" }}
        scope={{ projectId: "p1" }}
        actions={{}}
        expanded={false}
        onExpand={() => undefined}
      />,
    );
    await screen.findByText("Cached Protocol Title");
    first.unmount();

    // Re-open while resolve() is still pending: paints cached view on frame 0, action disabled while refreshing!
    nextResolve = deferred();
    const second = render(
      <ProtocolPeekCard
        target={{ plugin: "lens.t1826-proto", kind: "item", id: "x-1" }}
        scope={{ projectId: "p1" }}
        actions={{}}
        expanded={false}
        onExpand={() => undefined}
      />,
    );
    expect(second.container.querySelector('[data-peek-loading="true"]')).toBeNull();
    expect(screen.getByText("Cached Protocol Title")).toBeTruthy();
    expect(screen.getByText("Cached body v1")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Run action" }) as HTMLButtonElement).disabled).toBe(true);

    // Live resolve refreshes content and re-enables action.
    await act(async () => {
      nextResolve!.resolve(makeVisit(view2));
    });
    await screen.findByText("Fresh Protocol Title");
    expect((screen.getByRole("button", { name: "Run action" }) as HTMLButtonElement).disabled).toBe(false);
    second.unmount();

    // Denial (null) evicts the cached entry and fails closed immediately.
    nextResolve = deferred();
    const third = render(
      <ProtocolPeekCard
        target={{ plugin: "lens.t1826-proto", kind: "item", id: "x-1" }}
        scope={{ projectId: "p1" }}
        actions={{}}
        expanded={false}
        onExpand={() => undefined}
      />,
    );
    expect(screen.getByText("Fresh Protocol Title")).toBeTruthy();
    await act(async () => {
      nextResolve!.resolve(null);
    });
    await screen.findByText("Preview unavailable.");
    expect(screen.queryByText("Fresh Protocol Title")).toBeNull();
    third.unmount();

    // Subsequent open after denial sees no cached view (shows loading until resolved).
    nextResolve = deferred();
    const fourth = render(
      <ProtocolPeekCard
        target={{ plugin: "lens.t1826-proto", kind: "item", id: "x-1" }}
        scope={{ projectId: "p1" }}
        actions={{}}
        expanded={false}
        onExpand={() => undefined}
      />,
    );
    expect(fourth.container.querySelector('[data-peek-loading="true"]')).not.toBeNull();
    expect(screen.queryByText("Fresh Protocol Title")).toBeNull();
    unregisterPluginPeeks("lens.t1826-proto");
    await waitFor(() => expect(screen.getByText("Preview unavailable.")).toBeTruthy());
  });

  it("AgentPeekCard opens its live session synchronously on frame 0 without a loading flash", () => {
    const state: AgentPeekLiveState = {
      name: "Verifier",
      harness: "agy",
      state: "working",
      work: "Optimizing peeks",
      messages: [{ id: "m1", mine: false, author: "Verifier", body: "Instant agent peek", when: Date.now() }],
      canSend: true,
    };
    const session: AgentPeekSession = {
      getSnapshot: () => state,
      subscribe: () => () => undefined,
    };
    disposers.push(
      registerScopedReferenceKind({
        id: "test.t1826/agent",
        grammar: { type: "sigil-name", sigil: "@" },
        provider: {
          index: () => new Map([["Verifier", { id: "g\na_verifier\ns_verifier", label: "Verifier" }]]),
          confirm: () => ({ target: "Verifier" }),
          openPeekSession: () => session,
        },
        open: () => true,
      }),
    );

    const view = render(
      <PeekCard
        target={{
          kind: "scoped",
          style: "agent",
          reference: { kind: "test.t1826/agent", text: "@Verifier", value: "Verifier" },
          entry: { id: "g\na_verifier\ns_verifier", label: "Verifier" },
          scope: { gateway: "http://g" },
        }}
        actions={{}}
        expanded
        onExpand={() => undefined}
      />,
    );

    expect(view.container.querySelector(".lens-peek-loading")).toBeNull();
    expect(screen.getAllByText("Verifier").length).toBeGreaterThan(0);
    expect(screen.getByText("Instant agent peek")).toBeTruthy();
  });

  it("ProtocolPeekCard switching targets on the same mounted instance never cross-contaminates the cache", async () => {
    installLensRuntime(createTestRuntime());
    const pendingSecond = deferred<PeekVisit | null>();
    registerBuiltinPeekOwner(
      "lens.t1826-switch",
      { id: "item", version: 1, mode: "description" },
      {
        peekProvider: {
          resolve: (target) =>
            target.id === "item-1"
              ? Promise.resolve(
                  makeVisit({
                    header: { title: "First Item Secret" },
                    sections: [{ type: "text", text: "Only for item 1" }],
                    actions: [],
                  }),
                )
              : pendingSecond.promise,
        },
      },
    );

    const view = render(
      <ProtocolPeekCard
        target={{ plugin: "lens.t1826-switch", kind: "item", id: "item-1" }}
        scope={{ projectId: "p1" }}
        actions={{}}
        expanded={false}
        onExpand={() => undefined}
      />,
    );
    await screen.findByText("First Item Secret");

    // Switch target to item-2 while item-2's resolve is still pending:
    // item-1's view MUST NOT leak onto item-2 or into item-2's cache slot.
    view.rerender(
      <ProtocolPeekCard
        target={{ plugin: "lens.t1826-switch", kind: "item", id: "item-2" }}
        scope={{ projectId: "p1" }}
        actions={{}}
        expanded={false}
        onExpand={() => undefined}
      />,
    );
    expect(screen.queryByText("First Item Secret")).toBeNull();
    expect(view.container.querySelector('[data-peek-loading="true"]')).not.toBeNull();
    view.unmount();

    // Opening item-2 fresh still sees loading (never item-1's cached view).
    const fresh = render(
      <ProtocolPeekCard
        target={{ plugin: "lens.t1826-switch", kind: "item", id: "item-2" }}
        scope={{ projectId: "p1" }}
        actions={{}}
        expanded={false}
        onExpand={() => undefined}
      />,
    );
    expect(screen.queryByText("First Item Secret")).toBeNull();
    expect(fresh.container.querySelector('[data-peek-loading="true"]')).not.toBeNull();
  });
});
