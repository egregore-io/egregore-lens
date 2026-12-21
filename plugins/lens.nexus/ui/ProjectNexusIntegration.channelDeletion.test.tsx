// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectWidgetManagerContext } from "@/ui/design/primitives/projectWidgetSlots";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import {
  createDefaultLayout,
  createIdFactory,
  openSurface,
} from "@/ui/workbench/protocol/layoutReducer";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type {
  PluginContext,
  ProjectIntegrationRuntimeLink,
  ProjectRuntimeLinkActions,
} from "./plugin-api";
import type { NexusThread } from "./model";
import type { NexusSnapshot } from "./store";
import { NexusUi } from "./runtime";
import { makeConversation } from "./components/Conversation";
import { makeFramedConversation } from "./laneHeader";
import {
  NEXUS_THREAD_LINK_KIND,
  openProjectNexusLink,
  ProjectNexusIntegrationView,
  type ProjectNexusUi,
} from "./ProjectNexusIntegration";

afterEach(cleanup);

const GATEWAY = "http://127.0.0.1:4100";
const GATEWAY_B = "http://127.0.0.1:4200";
const THREAD_ID = "th_sprint_1";

function makeThreadLink(
  name: string,
  overrides: Partial<ProjectIntegrationRuntimeLink> = {},
): ProjectIntegrationRuntimeLink {
  return {
    id: `link-thread-${name}`,
    project_id: "proj-1",
    kind: NEXUS_THREAD_LINK_KIND,
    source: GATEWAY,
    target_id: name,
    role: "member",
    created_at: 1,
    updated_at: 1,
    provider_id: "lens.nexus",
    integration_id: "nexus",
    metadata: { label: name },
    ...overrides,
  };
}

function makeHarness({
  threads = [{ name: "sprint-sync", threadId: THREAD_ID, members: ["sender"], lastAt: null }],
  connected = true,
  gatewayOffline = false,
  gatewayUrl = GATEWAY,
  sourceEpoch = 1,
  rosterEpoch = sourceEpoch,
  errors = {},
}: {
  threads?: NexusThread[];
  connected?: boolean;
  gatewayOffline?: boolean;
  gatewayUrl?: string;
  sourceEpoch?: number;
  rosterEpoch?: number | null;
  errors?: NexusSnapshot["errors"];
} = {}) {
  let snapshot: NexusSnapshot = {
    status: { configured: true, connected, gatewayUrl },
    gatewayOffline,
    loading: false,
    members: [],
    threads,
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors,
    sourceEpoch,
    rosterEpoch,
  };
  const listeners = new Set<() => void>();
  const setSnapshot = (next: Partial<NexusSnapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const fn of listeners) fn();
  };
  const refresh = vi.fn(async () => undefined);
  const deleteThread = vi.fn(
    async (
      name: string,
      _options?: {
        expectedGatewayUrl?: string | null;
        expectedThreadId?: string | null;
        navigate?: boolean;
      },
    ) => {
      snapshot = {
        ...snapshot,
        threads: snapshot.threads.filter((thread) => thread.name !== name),
      };
      for (const fn of listeners) fn();
    },
  );
  const ui: ProjectNexusUi = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      refresh,
    },
    conversationRows: async () => [],
    deleteThread,
  };
  return { ui, setSnapshot, refresh, deleteThread };
}

function committedReceipt(id: string, targetId = "sprint-sync") {
  return {
    status: "committed" as const,
    receipt: {
      id,
      kind: NEXUS_THREAD_LINK_KIND,
      source: GATEWAY,
      targetId,
      role: "member",
      createdAt: 1,
      updatedAt: 1,
    },
  };
}

describe("project rail channel deletion with confirmation", () => {
  it("deletes a channel from the project rail via right-click context menu with confirmation and removes its project link", async () => {
    const harness = makeHarness();
    let links: ProjectIntegrationRuntimeLink[] = [makeThreadLink("sprint-sync")];
    const onSelect = vi.fn();
    let rerenderView: () => void = () => {};

    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(),
      remove: vi.fn(async ({ id }) => {
        links = links.filter((row) => row.id !== id);
        rerenderView();
        return committedReceipt(id);
      }),
    };

    const renderView = () => (
      <ProjectWidgetManagerContext.Provider
        value={{ linkId: null, menuItems: new Map(), status: null, compactRows: true }}
      >
        <ProjectNexusIntegrationView
          mode="summary"
          projectId="proj-1"
          runtimeLinks={links}
          selectedId={null}
          onSelect={onSelect}
          runtimeLinkActions={actions}
          ui={harness.ui}
        />
      </ProjectWidgetManagerContext.Provider>
    );

    const view = render(renderView());
    rerenderView = () => view.rerender(renderView());

    const row = screen.getByRole("button", { name: /^#sprint-sync/i });
    fireEvent.contextMenu(row);
    expect(onSelect).not.toHaveBeenCalled();

    const deleteItem = await screen.findByRole("menuitem", { name: "Delete channel…" });
    fireEvent.click(deleteItem);

    const dialog = await screen.findByRole("dialog", { name: "Delete #sprint-sync?" });
    expect(dialog.textContent).toContain("deletes #sprint-sync on Nexus and removes it from this project");
    expect(dialog.textContent).toContain("Channel history on the Gateway becomes inaccessible.");

    // Cancel aborts without mutating Gateway or project links.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(harness.deleteThread).not.toHaveBeenCalled();
    expect(actions.remove).not.toHaveBeenCalled();

    // Confirm deletes on Gateway with expectedGatewayUrl and expectedThreadId, then unlinks the project row.
    fireEvent.contextMenu(screen.getByRole("button", { name: /^#sprint-sync/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete channel…" }));
    const confirmDialog = await screen.findByRole("dialog", { name: "Delete #sprint-sync?" });
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete channel" }));

    await waitFor(() => {
      expect(harness.deleteThread).toHaveBeenCalledWith("sprint-sync", {
        expectedGatewayUrl: GATEWAY,
        expectedThreadId: THREAD_ID,
        navigate: false,
      });
    });
    await waitFor(() => {
      expect(actions.remove).toHaveBeenCalledWith({ id: "link-thread-sprint-sync" });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: /^#sprint-sync/i })).toBeNull();
    expect(screen.getByText("No channels linked")).toBeTruthy();
  });

  it("offers Delete channel… in the project-scoped overflow menu alongside Unlink", async () => {
    const harness = makeHarness();
    const links: ProjectIntegrationRuntimeLink[] = [makeThreadLink("sprint-sync")];
    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(),
      remove: vi.fn(async ({ id }) => committedReceipt(id)),
    };

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={links}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    const actionsBtn = screen.getByRole("button", { name: "Actions for #sprint-sync" });
    fireEvent.pointerDown(actionsBtn, { button: 0, ctrlKey: false });
    fireEvent.click(actionsBtn);

    expect(await screen.findByRole("menuitem", { name: "Unlink" })).toBeTruthy();
    const deleteItem = await screen.findByRole("menuitem", { name: "Delete channel…" });
    fireEvent.click(deleteItem);

    const dialog = await screen.findByRole("dialog", { name: "Delete #sprint-sync?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete channel" }));

    await waitFor(() => {
      expect(harness.deleteThread).toHaveBeenCalledWith("sprint-sync", {
        expectedGatewayUrl: GATEWAY,
        expectedThreadId: THREAD_ID,
        navigate: false,
      });
    });
    await waitFor(() => {
      expect(actions.remove).toHaveBeenCalledWith({ id: "link-thread-sprint-sync" });
    });
  });

  it("keeps the confirmation dialog open with the Gateway error and never unlinks when deleteThread fails", async () => {
    const harness = makeHarness();
    harness.deleteThread.mockRejectedValueOnce(new Error("permission denied"));
    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(),
      remove: vi.fn(),
    };

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeThreadLink("sprint-sync")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: /^#sprint-sync/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete channel…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete #sprint-sync?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete channel" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Nexus rejected the action: permission denied");
    });
    expect(screen.getByRole("dialog", { name: "Delete #sprint-sync?" })).toBeTruthy();
    expect(actions.remove).not.toHaveBeenCalled();
  });

  it("surfaces an honest alert with link-only recovery without retrying deleteThread when unlink fails after Gateway deletion", async () => {
    const harness = makeHarness();
    let links: ProjectIntegrationRuntimeLink[] = [makeThreadLink("sprint-sync")];
    let rerenderView: () => void = () => {};
    let attempt = 0;
    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(),
      remove: vi.fn(async ({ id }) => {
        attempt += 1;
        if (attempt === 1) {
          return {
            status: "refused" as const,
            code: "unavailable" as const,
            message: "store offline",
          };
        }
        links = links.filter((row) => row.id !== id);
        rerenderView();
        return committedReceipt(id);
      }),
    };

    const renderView = () => (
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={links}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />
    );
    const view = render(renderView());
    rerenderView = () => view.rerender(renderView());

    fireEvent.contextMenu(screen.getByRole("button", { name: /^#sprint-sync/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete channel…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete #sprint-sync?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete channel" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Deleted #sprint-sync on Nexus, but could not unlink it from this project",
      );
    });
    expect(harness.deleteThread).toHaveBeenCalledTimes(1);
    expect(actions.remove).toHaveBeenCalledTimes(1);

    // Clicking the recovery button finishes unlinking WITHOUT issuing another DELETE.
    const retryBtn = screen.getByRole("button", { name: "Unlink #sprint-sync" });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(actions.remove).toHaveBeenCalledTimes(2));
    expect(harness.deleteThread).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Unlink #sprint-sync" })).toBeNull());
  });

  it("retires the confirmation dialog without deleting if Gateway or sourceEpoch changes while open, and hides menu when offline", async () => {
    const harness = makeHarness();
    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(),
      remove: vi.fn(),
    };

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeThreadLink("sprint-sync")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: /^#sprint-sync/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete channel…" }));
    await screen.findByRole("dialog", { name: "Delete #sprint-sync?" });

    // Switching Gateway retires the open dialog cleanly.
    act(() => {
      harness.setSnapshot({
        status: { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:4200" },
        sourceEpoch: 2,
        rosterEpoch: 2,
      });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(harness.deleteThread).not.toHaveBeenCalled();

    // Going offline suppresses the delete context menu completely.
    act(() => {
      harness.setSnapshot({
        status: { configured: true, connected: true, gatewayUrl: GATEWAY },
        gatewayOffline: true,
        sourceEpoch: 3,
        rosterEpoch: 3,
      });
    });
    fireEvent.contextMenu(screen.getByRole("button", { name: /^#sprint-sync/i }));
    expect(screen.queryByRole("menuitem", { name: "Delete channel…" })).toBeNull();
  });

  it.each(["summary", "expanded"] as const)("%s allows deleting an externally linked live channel without calling scoped runtimeLinkActions.remove", async mode => {
    const harness = makeHarness();
    if (mode === "expanded") harness.ui.ctx = { backend: { invoke: vi.fn() } };
    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(),
      remove: vi.fn(),
    };

    render(
      <ProjectNexusIntegrationView
        mode={mode}
        {...(mode === "expanded" && { agentLaunch: { projectName: "Nexus", folders: [] } })}
        projectId="proj-1"
        runtimeLinks={[makeThreadLink("sprint-sync", { provider_id: null, integration_id: null })]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    // External link still has no Actions `...` button (C35 Amendment 7.5).
    expect(screen.queryByRole("button", { name: "Actions for #sprint-sync" })).toBeNull();

    fireEvent.contextMenu(screen.getByRole("button", { name: /^#sprint-sync/i }));
    const remove = await screen.findByRole("menuitem", { name: "Delete channel…" });
    expect(screen.queryByRole("menuitem", { name: "Unlink" })).toBeNull();
    fireEvent.click(remove);
    const dialog = await screen.findByRole("dialog", { name: "Delete #sprint-sync?" });
    expect(dialog.textContent).not.toContain("removes it from this project");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete channel" }));

    await waitFor(() => {
      expect(harness.deleteThread).toHaveBeenCalledWith("sprint-sync", {
        expectedGatewayUrl: GATEWAY,
        expectedThreadId: THREAD_ID,
        navigate: false,
      });
    });
    expect(actions.remove).not.toHaveBeenCalled();
  });

  it("requires durable threadId and refuses deletion if the channel is replaced by a different threadId", async () => {
    // Missing threadId fails closed on menu admission.
    const missingIdHarness = makeHarness({
      threads: [{ name: "sprint-sync", members: ["sender"], lastAt: null }],
    });
    const actions: ProjectRuntimeLinkActions = { add: vi.fn(), remove: vi.fn() };
    const { unmount } = render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeThreadLink("sprint-sync")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={missingIdHarness.ui}
      />,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: /^#sprint-sync/i }));
    expect(screen.queryByRole("menuitem", { name: "Delete channel…" })).toBeNull();
    unmount();

    // Open confirm for th_sprint_1, then another operator deletes + recreates #sprint-sync as th_sprint_2.
    const harness = makeHarness();
    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeThreadLink("sprint-sync")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: /^#sprint-sync/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete channel…" }));
    await screen.findByRole("dialog", { name: "Delete #sprint-sync?" });

    act(() => {
      harness.setSnapshot({
        threads: [{ name: "sprint-sync", threadId: "th_sprint_2", members: ["sender"], lastAt: null }],
      });
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(harness.deleteThread).not.toHaveBeenCalled();
    expect(actions.remove).not.toHaveBeenCalled();
  });

  it("fails closed on menu admission and on confirm when the threads roster refresh failed", async () => {
    const harness = makeHarness();
    const actions: ProjectRuntimeLinkActions = { add: vi.fn(), remove: vi.fn() };
    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeThreadLink("sprint-sync")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    // Open dialog while threads roster is fresh.
    fireEvent.contextMenu(screen.getByRole("button", { name: /^#sprint-sync/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete channel…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete #sprint-sync?" });

    // Threads read fails while members/status stay healthy; confirm must NOT delete.
    harness.setSnapshot({ errors: { threads: "threads timeout" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete channel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(harness.deleteThread).not.toHaveBeenCalled();
    expect(actions.remove).not.toHaveBeenCalled();

    // Menu admission also fails closed while errors.threads is set.
    fireEvent.contextMenu(screen.getByRole("button", { name: /^#sprint-sync/i }));
    expect(screen.queryByRole("menuitem", { name: "Delete channel…" })).toBeNull();
  });

  it("NexusUi.deleteThread forwards expectedGatewayUrl and expectedThreadId, skips navigation when navigate=false, and refuses when Gateway changed", async () => {
    let gatewayUrl = GATEWAY;
    const openSurface = vi.fn();
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return { configured: true, connected: true, gatewayUrl, writeAuthenticated: true };
      }
      if (verb === "members") return { members: [] };
      if (verb === "threads") return { threads: [{ name: "sprint-sync", threadId: THREAD_ID, members: [], lastAt: null }] };
      if (verb === "delete_thread") return { ok: true };
      return {};
    });
    const ctx = {
      backend: { invoke },
      events: { on: () => () => undefined },
      storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => undefined },
      nav: { openSurface },
      fail: vi.fn(),
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      ui.claimLane("thread", "sprint-sync");
      openSurface.mockClear();
      await ui.deleteThread("sprint-sync", {
        expectedGatewayUrl: GATEWAY,
        expectedThreadId: THREAD_ID,
        navigate: false,
      });
      expect(invoke).toHaveBeenCalledWith("delete_thread", {
        name: "sprint-sync",
        expectedGatewayUrl: GATEWAY,
        expectedThreadId: THREAD_ID,
      });
      expect(ui.activeLane()).toBeNull();
      expect(openSurface).not.toHaveBeenCalled();

      invoke.mockClear();
      gatewayUrl = GATEWAY_B;
      await ui.store.refresh();
      await expect(
        ui.deleteThread("sprint-sync", {
          expectedGatewayUrl: GATEWAY,
          expectedThreadId: THREAD_ID,
        }),
      ).rejects.toThrow(/Gateway changed/i);
      expect(invoke).not.toHaveBeenCalledWith("delete_thread", expect.anything());
    } finally {
      ui.dispose();
    }
  });

  it("fences late NexusUi.deleteThread completion from Gateway A so it never clears Gateway B's same-name thread lane", async () => {
    let gatewayUrl = GATEWAY;
    let releaseDeleteA: (() => void) | null = null;
    const openSurface = vi.fn();
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return { configured: true, connected: true, gatewayUrl, writeAuthenticated: true };
      }
      if (verb === "members") return { members: [] };
      if (verb === "threads") {
        return {
          threads: [
            {
              name: "sprint-sync",
              threadId: gatewayUrl === GATEWAY ? "th_a_1" : "th_b_1",
              members: [],
              lastAt: null,
            },
          ],
        };
      }
      if (verb === "delete_thread") {
        return await new Promise<{ ok: boolean }>((resolve) => {
          releaseDeleteA = () => resolve({ ok: true });
        });
      }
      return {};
    });
    const ctx = {
      backend: { invoke },
      events: { on: () => () => undefined },
      storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => undefined },
      nav: { openSurface },
      fail: vi.fn(),
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const pendingDeleteA = ui.deleteThread("sprint-sync", {
        expectedGatewayUrl: GATEWAY,
        expectedThreadId: "th_a_1",
        navigate: false,
      });
      await waitFor(() => expect(releaseDeleteA).not.toBeNull());

      // Switch to Gateway B and open Gateway B's same-name #sprint-sync lane.
      gatewayUrl = GATEWAY_B;
      await ui.store.refresh();
      ui.claimLane("thread", "sprint-sync");
      expect(ui.activeLane()).toEqual({ mode: "thread", target: "sprint-sync" });

      // Release Gateway A's committed delete reply; it must resolve cleanly
      // without clearing Gateway B's active lane or navigating.
      releaseDeleteA!();
      await expect(pendingDeleteA).resolves.toBeUndefined();
      expect(ui.activeLane()).toEqual({ mode: "thread", target: "sprint-sync" });
      expect(openSurface).not.toHaveBeenCalled();
    } finally {
      ui.dispose();
    }
  });

  it("turns an already-mounted deleted channel read-only without a writable composer", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    let threads: NexusThread[] = [
      { name: "sprint-sync", threadId: THREAD_ID, members: ["sender"], lastAt: 1000 },
    ];
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return { configured: true, connected: true, gatewayUrl: GATEWAY, writeAuthenticated: true };
      }
      if (verb === "members") return { members: [{ name: "sender", agentId: "a_1", sessionId: "s_1", presence: "online" }] };
      if (verb === "threads") return { threads };
      if (verb === "thread_history") {
        return { entries: [{ from: "sender", when: 1000, summary: null, body: "Before deletion" }] };
      }
      if (verb === "thread_metadata") return { metadata: {} };
      if (verb === "delete_thread") {
        threads = [];
        return { ok: true };
      }
      return {};
    });
    const ctx = {
      backend: { invoke },
      events: { on: () => () => undefined },
      storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => undefined },
      nav: { openSurface: vi.fn() },
      fail: vi.fn(),
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const Conversation = makeConversation(ui);
      render(
        <Conversation
          params={{ mode: "thread", target: "sprint-sync", gatewayUrl: GATEWAY }}
          active
          updateParams={() => {}}
        />,
      );
      await screen.findByText("Before deletion");
      expect(screen.getByPlaceholderText("Message # sprint-sync…")).toBeTruthy();

      await act(async () => {
        await ui.deleteThread("sprint-sync", {
          expectedGatewayUrl: GATEWAY,
          expectedThreadId: THREAD_ID,
          navigate: false,
        });
      });

      await waitFor(() => {
        expect(screen.getByTestId("nexus-thread-deleted").textContent).toContain(
          "#sprint-sync is no longer on this Gateway.",
        );
      });
      expect(screen.queryByPlaceholderText("Message # sprint-sync…")).toBeNull();
    } finally {
      ui.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("retires an already-mounted old composer immediately when a same-Gateway replacement takes the channel name", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    let threads: NexusThread[] = [
      { name: "sprint-sync", threadId: "t_original", members: ["sender"], lastAt: 1000 },
    ];
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return { configured: true, connected: true, gatewayUrl: GATEWAY, writeAuthenticated: true };
      }
      if (verb === "members") return { members: [{ name: "sender", agentId: "a_1", sessionId: "s_1", presence: "online" }] };
      if (verb === "threads") return { threads };
      if (verb === "thread_history") {
        return { entries: [{ from: "sender", when: 1000, summary: null, body: "Original channel message" }] };
      }
      if (verb === "thread_metadata") return { metadata: {} };
      if (verb === "delete_thread") {
        // Replacement channel recreated under the same name before roster settles.
        threads = [{ name: "sprint-sync", threadId: "t_replacement", members: ["implementer"], lastAt: 2000 }];
        return { ok: true };
      }
      return {};
    });
    const ctx = {
      backend: { invoke },
      events: { on: () => () => undefined },
      storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => undefined },
      nav: { openSurface: vi.fn() },
      fail: vi.fn(),
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const Conversation = makeConversation(ui);
      const { unmount } = render(
        <Conversation
          params={{ mode: "thread", target: "sprint-sync", gatewayUrl: GATEWAY }}
          active
          updateParams={() => {}}
        />,
      );
      await screen.findByText("Original channel message");
      expect(screen.getByPlaceholderText("Message # sprint-sync…")).toBeTruthy();

      await act(async () => {
        await ui.deleteThread("sprint-sync", {
          expectedGatewayUrl: GATEWAY,
          expectedThreadId: "t_original",
          navigate: false,
        });
      });

      // Old mounted pane must remain read-only with no writable composer even though B now owns #sprint-sync.
      expect(ui.store.getSnapshot().threads[0]?.threadId).toBe("t_replacement");
      expect(screen.queryByPlaceholderText("Message # sprint-sync…")).toBeNull();
      unmount();

      // A freshly mounted pane explicitly binds the replacement incarnation B and is writable.
      render(
        <Conversation
          params={{ mode: "thread", target: "sprint-sync", gatewayUrl: GATEWAY }}
          active
          updateParams={() => {}}
        />,
      );
      await screen.findByText("Original channel message");
      expect(screen.getByPlaceholderText("Message # sprint-sync…")).toBeTruthy();
    } finally {
      ui.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("keeps a newly opened same-Gateway replacement lane when the delayed previous delete commits", async () => {
    let threadId = "t_original";
    let ack!: () => void;
    const pending = new Promise<void>((resolve) => { ack = resolve; });
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return { configured: true, connected: true, gatewayUrl: GATEWAY, writeAuthenticated: true };
      }
      if (verb === "members") return { members: [] };
      if (verb === "threads") return { threads: [{ name: "sprint-sync", threadId, members: [], lastAt: null }] };
      if (verb === "delete_thread") {
        await pending;
        return { ok: true };
      }
      return {};
    });
    const ctx = {
      backend: { invoke },
      events: { on: () => () => undefined },
      storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => undefined },
      nav: { openSurface: vi.fn() },
      fail: vi.fn(),
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      ui.claimLane("thread", "sprint-sync");
      const deletion = ui.deleteThread("sprint-sync", {
        expectedGatewayUrl: GATEWAY,
        expectedThreadId: "t_original",
        navigate: false,
      });
      ui.releaseLane("thread", "sprint-sync");
      threadId = "t_replacement";
      await ui.store.refresh();
      ui.claimLane("thread", "sprint-sync");
      const replacement = ui.activeLane();
      expect(replacement).not.toBeNull();

      ack();
      await deletion;
      expect(ui.activeLane()).toBe(replacement);
    } finally {
      ack();
      ui.dispose();
    }
  });

  it("never unlinks a project row when a replacement channel with a different threadId takes its name before unlink", async () => {
    const harness = makeHarness();
    harness.deleteThread.mockImplementationOnce(async () => {
      harness.setSnapshot({
        threads: [{ name: "sprint-sync", threadId: "th_replacement_2", members: ["implementer"], lastAt: null }],
      });
    });
    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(),
      remove: vi.fn(async ({ id }) => committedReceipt(id)),
    };

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeThreadLink("sprint-sync")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: /^#sprint-sync/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete channel…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete #sprint-sync?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete channel" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "replacement #sprint-sync now exists; project link was left intact",
      );
    });
    expect(harness.deleteThread).toHaveBeenCalledTimes(1);
    expect(actions.remove).not.toHaveBeenCalled();
  });

  it("retires the mounted framed channel header and blocks stale membership mutations when replaced by a new threadId", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    let threads: NexusThread[] = [
      { name: "sprint-sync", threadId: "t_original", members: ["sender"], lastAt: 1000 },
    ];
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return { configured: true, connected: true, gatewayUrl: GATEWAY, writeAuthenticated: true };
      }
      if (verb === "members") {
        return {
          members: [
            { name: "sender", agentId: "a_1", sessionId: "s_1", presence: "online" },
            { name: "evaluator", agentId: "a_2", sessionId: "s_2", presence: "online" },
          ],
        };
      }
      if (verb === "channel_roster") {
        return {
          members: [
            { name: "sender", agentId: "a_1", sessionId: "s_1", presence: "online", kind: "agent" },
            { name: "evaluator", agentId: "a_2", sessionId: "s_2", presence: "online", kind: "agent" },
          ],
        };
      }
      if (verb === "threads") return { threads };
      if (verb === "thread_history") {
        return { entries: [{ from: "sender", when: 1000, summary: null, body: "Framed original message" }] };
      }
      if (verb === "thread_metadata") return { metadata: {} };
      if (verb === "delete_thread") {
        threads = [{ name: "sprint-sync", threadId: "t_replacement", members: ["implementer"], lastAt: 2000 }];
        return { ok: true };
      }
      if (verb === "add_thread_member" || verb === "remove_thread_member") return { ok: true };
      return {};
    });
    const ctx = {
      backend: { invoke },
      events: { on: () => () => undefined },
      storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => undefined },
      nav: { openSurface: vi.fn() },
      fail: vi.fn(),
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext;
    const ui = new NexusUi(ctx);
    try {
      await ui.store.refresh();
      const Framed = makeFramedConversation(ui, makeConversation(ui));
      const openA = openProjectNexusLink(ui.store.getSnapshot(), {
        projectId: "proj-1",
        selectedId: "link-thread-sprint-sync",
        runtimeLinks: [makeThreadLink("sprint-sync")],
      });
      render(
        <SurfaceFrame
          frameKey="thread-a"
          placement="split"
          title="# sprint-sync"
          policy={() => ({ placement: "split", title: "# sprint-sync", handlers: {} })}
        >
          <Framed
            params={openA.params ?? {}}
            chatBinding={openA.chatBinding}
            active
            updateParams={() => {}}
          />
        </SurfaceFrame>,
      );

      await screen.findByText("Framed original message");
      expect(screen.getByPlaceholderText("Message # sprint-sync…")).toBeTruthy();
      const moreBtn = screen.getByRole("button", { name: /^More for / });
      fireEvent.keyDown(moreBtn, { key: "ArrowDown" });
      const membersSub = await screen.findByRole("menuitem", { name: "Members" });
      fireEvent.keyDown(membersSub, { key: "ArrowRight" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Add member" }));
      await screen.findByRole("dialog", { name: "Add members" });

      await act(async () => {
        await ui.deleteThread("sprint-sync", {
          expectedGatewayUrl: GATEWAY,
          expectedThreadId: "t_original",
          navigate: false,
        });
      });

      // Retired A frame must close the held Members dialog, hide Members controls,
      // and retire the composer even though replacement B now owns #sprint-sync.
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add members" })).toBeNull());
      expect(screen.queryByRole("button", { name: /^Members \(/ })).toBeNull();
      const retiredMore = screen.queryByRole("button", { name: /^More for / });
      if (retiredMore) {
        fireEvent.keyDown(retiredMore, { key: "ArrowDown" });
        expect(screen.queryByRole("menuitem", { name: "Members" })).toBeNull();
      }
      expect(screen.queryByPlaceholderText("Message # sprint-sync…")).toBeNull();

      // Direct membership write carrying A's stale incarnation refuses at dispatch.
      await expect(
        ui.addThreadMember("sprint-sync", "evaluator", {
          gatewayUrl: GATEWAY,
          sourceEpoch: 1,
          threadId: "t_original",
        }),
      ).rejects.toThrow(/membership source has changed/i);
      await expect(
        ui.removeThreadMember("sprint-sync", "implementer", {
          gatewayUrl: GATEWAY,
          sourceEpoch: 1,
          threadId: "t_original",
        }),
      ).rejects.toThrow(/membership source has changed/i);
      expect(invoke).not.toHaveBeenCalledWith("add_thread_member", expect.anything());
      expect(invoke).not.toHaveBeenCalledWith("remove_thread_member", expect.anything());
    } finally {
      ui.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("opens a distinct side-chat pane for a replacement channel while deduping same-incarnation clicks", () => {
    const link = makeThreadLink("sprint-sync");
    const snapA: NexusSnapshot = {
      status: { configured: true, connected: true, gatewayUrl: GATEWAY },
      gatewayOffline: false,
      loading: false,
      members: [],
      threads: [{ name: "sprint-sync", threadId: "t_original", members: ["sender"], lastAt: 1000 }],
      runtimes: [],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      sourceEpoch: 1,
      rosterEpoch: 1,
    };
    const snapB: NexusSnapshot = {
      ...snapA,
      threads: [{ name: "sprint-sync", threadId: "t_replacement", members: ["implementer"], lastAt: 2000 }],
    };

    const targetA = openProjectNexusLink(snapA, {
      projectId: "proj-1",
      selectedId: link.id,
      runtimeLinks: [link],
    });
    const targetA2 = openProjectNexusLink(snapA, {
      projectId: "proj-1",
      selectedId: link.id,
      runtimeLinks: [link],
    });
    const targetB = openProjectNexusLink(snapB, {
      projectId: "proj-1",
      selectedId: link.id,
      runtimeLinks: [link],
    });

    expect(targetA.params).toMatchObject({ mode: "thread", target: "sprint-sync", threadId: "t_original" });
    expect(targetB.params).toMatchObject({ mode: "thread", target: "sprint-sync", threadId: "t_replacement" });

    const ids = createIdFactory(1);
    let layout = createDefaultLayout(ids);
    const openSide = (t: typeof targetA) => {
      const opened = openSurface(
        layout,
        {
          kind: "extension",
          extensionId: t.extensionId,
          extensionSurfaceId: t.surfaceId,
          params: t.params,
          title: t.title,
          chatBinding: t.chatBinding,
          regionAffinity: "right",
        },
        ids,
      );
      layout = opened.state;
      return opened.surfaceId;
    };

    const paneAId = openSide(targetA);
    expect(
      Object.values(layout.surfaces).filter((s) => s.extensionSurfaceId === "nexus-conversation"),
    ).toHaveLength(1);

    // Clicking the same incarnation A again dedupes and refocuses pane A.
    expect(openSide(targetA2)).toBe(paneAId);
    expect(
      Object.values(layout.surfaces).filter((s) => s.extensionSurfaceId === "nexus-conversation"),
    ).toHaveLength(1);

    // Clicking replacement B opens a NEW pane without closing or refocusing retired pane A.
    const paneBId = openSide(targetB);
    expect(paneBId).not.toBe(paneAId);
    const sidePanes = Object.values(layout.surfaces).filter(
      (s) => s.extensionSurfaceId === "nexus-conversation",
    );
    expect(sidePanes).toHaveLength(2);
    expect(layout.surfaces[paneBId]?.params).toMatchObject({ threadId: "t_replacement" });

    // Clicking replacement B again dedupes onto pane B.
    expect(openSide(targetB)).toBe(paneBId);
    expect(
      Object.values(layout.surfaces).filter((s) => s.extensionSurfaceId === "nexus-conversation"),
    ).toHaveLength(2);
  });
});
