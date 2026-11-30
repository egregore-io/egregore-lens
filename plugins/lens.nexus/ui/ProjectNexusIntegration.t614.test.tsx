// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectWidgetManagerContext } from "@/ui/design/primitives/projectWidgetSlots";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type {
  PluginContext,
  ProjectIntegrationRuntimeLink,
  ProjectRuntimeLinkActions,
} from "./plugin-api";
import type { NexusThread } from "./model";
import type { NexusSnapshot } from "./store";
import { NexusUi } from "./runtime";
import {
  NEXUS_THREAD_LINK_KIND,
  ProjectNexusIntegrationView,
  type ProjectNexusUi,
} from "./ProjectNexusIntegration";

afterEach(cleanup);

const GATEWAY = "http://127.0.0.1:4100";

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
  threads = [{ name: "sprint-sync", members: ["ada"], lastAt: null }],
  connected = true,
  gatewayOffline = false,
  gatewayUrl = GATEWAY,
  sourceEpoch = 1,
  rosterEpoch = sourceEpoch,
}: {
  threads?: NexusThread[];
  connected?: boolean;
  gatewayOffline?: boolean;
  gatewayUrl?: string;
  sourceEpoch?: number;
  rosterEpoch?: number | null;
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
    errors: {},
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
      _options?: { expectedGatewayUrl?: string | null; navigate?: boolean },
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

describe("T-614 project rail channel deletion with confirmation", () => {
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

    // Cancel aborts without mutating Gateway or project links.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(harness.deleteThread).not.toHaveBeenCalled();
    expect(actions.remove).not.toHaveBeenCalled();

    // Confirm deletes on Gateway with expectedGatewayUrl, then unlinks the project row.
    fireEvent.contextMenu(screen.getByRole("button", { name: /^#sprint-sync/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete channel…" }));
    const confirmDialog = await screen.findByRole("dialog", { name: "Delete #sprint-sync?" });
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete channel" }));

    await waitFor(() => {
      expect(harness.deleteThread).toHaveBeenCalledWith("sprint-sync", {
        expectedGatewayUrl: GATEWAY,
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

  it("surfaces an honest alert without retrying deleteThread when unlink fails after Gateway deletion", async () => {
    const harness = makeHarness();
    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(),
      remove: vi.fn(async () => ({
        status: "refused" as const,
        code: "unavailable" as const,
        message: "store offline",
      })),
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
        "Deleted #sprint-sync on Nexus, but could not unlink it from this project",
      );
    });
    expect(harness.deleteThread).toHaveBeenCalledTimes(1);
    expect(actions.remove).toHaveBeenCalledTimes(1);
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

  it("allows deleting an externally linked live channel without calling scoped runtimeLinkActions.remove", async () => {
    const harness = makeHarness();
    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(),
      remove: vi.fn(),
    };

    render(
      <ProjectNexusIntegrationView
        mode="summary"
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
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete channel…" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete #sprint-sync?" });
    expect(dialog.textContent).not.toContain("removes it from this project");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete channel" }));

    await waitFor(() => {
      expect(harness.deleteThread).toHaveBeenCalledWith("sprint-sync", {
        expectedGatewayUrl: GATEWAY,
        navigate: false,
      });
    });
    expect(actions.remove).not.toHaveBeenCalled();
  });

  it("NexusUi.deleteThread forwards expectedGatewayUrl, skips Nexus surface navigation when navigate=false, and refuses when Gateway changed", async () => {
    let gatewayUrl = GATEWAY;
    const openSurface = vi.fn();
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") {
        return { configured: true, connected: true, gatewayUrl, writeAuthenticated: true };
      }
      if (verb === "members") return { members: [] };
      if (verb === "threads") return { threads: [{ name: "sprint-sync", members: [], lastAt: null }] };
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
      await ui.deleteThread("sprint-sync", { expectedGatewayUrl: GATEWAY, navigate: false });
      expect(invoke).toHaveBeenCalledWith("delete_thread", {
        name: "sprint-sync",
        expectedGatewayUrl: GATEWAY,
      });
      expect(ui.activeLane()).toBeNull();
      expect(openSurface).not.toHaveBeenCalled();

      invoke.mockClear();
      gatewayUrl = "http://127.0.0.1:4200";
      await ui.store.refresh();
      await expect(
        ui.deleteThread("sprint-sync", { expectedGatewayUrl: GATEWAY }),
      ).rejects.toThrow(/Gateway changed/i);
      expect(invoke).not.toHaveBeenCalledWith("delete_thread", expect.anything());
    } finally {
      ui.dispose();
    }
  });
});
