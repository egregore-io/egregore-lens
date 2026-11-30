// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectWidgetManagerContext } from "@/ui/design/primitives/projectWidgetSlots";
import type {
  ProjectIntegrationRuntimeLink,
  ProjectRuntimeLinkActions,
} from "./plugin-api";
import type { NexusMember, NexusThread } from "./model";
import type { NexusSnapshot } from "./store";
import {
  NEXUS_AGENT_LINK_KIND,
  NEXUS_THREAD_LINK_KIND,
  ProjectNexusIntegrationView,
  type ProjectNexusUi,
} from "./ProjectNexusIntegration";

afterEach(cleanup);

const GATEWAY = "http://127.0.0.1:4100";

function makeMember(
  overrides: Partial<NexusMember> & { name: string },
): NexusMember {
  return {
    agent: "claude",
    agentId: `a_${overrides.name}`,
    sessionId: `s_${overrides.name}`,
    role: null,
    currentWork: null,
    presence: "online",
    ...overrides,
  };
}

function makeLink(
  kind: typeof NEXUS_AGENT_LINK_KIND | typeof NEXUS_THREAD_LINK_KIND,
  targetId: string,
  label = targetId,
): ProjectIntegrationRuntimeLink {
  return {
    id: `link-${kind}-${targetId}`,
    project_id: "proj-1",
    kind,
    source: GATEWAY,
    target_id: targetId,
    role: "member",
    created_at: 1,
    updated_at: 1,
    provider_id: "lens.nexus",
    integration_id: "nexus",
    metadata: { label },
  };
}

function makeHarness({
  members = [],
  threads = [],
  connected = true,
  gatewayOffline = false,
}: {
  members?: NexusMember[];
  threads?: NexusThread[];
  connected?: boolean;
  gatewayOffline?: boolean;
}) {
  let snapshot: NexusSnapshot = {
    status: { configured: true, connected, gatewayUrl: GATEWAY },
    gatewayOffline,
    loading: false,
    members,
    threads,
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
  };
  const listeners = new Set<() => void>();
  const createThread = vi.fn(
    async (
      name: string,
      selectedMembers: string[] = [],
      _options?: { expectedGatewayUrl?: string | null; open?: boolean },
    ) => {
      snapshot = {
        ...snapshot,
        threads: [
          ...snapshot.threads,
          { name, members: selectedMembers, lastAt: null },
        ],
      };
      for (const fn of listeners) fn();
    },
  );
  const renameAgent = vi.fn(
    async (_source: string, _currentName: string, nextName: string) => nextName,
  );
  const killAgent = vi.fn(async () => undefined);
  const deleteAgent = vi.fn(async () => undefined);

  const ui: ProjectNexusUi = {
    store: {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      refresh: async () => undefined,
    },
    conversationRows: async () => [],
    createThread,
    renameAgent,
    killAgent,
    deleteAgent,
  };

  return {
    ui,
    createThread,
    renameAgent,
    killAgent,
    deleteAgent,
  };
}

describe("T-600 project rail CHANNELS + and AGENTS context menu", () => {
  it("shows + on CHANNELS heading, limits member choices to the project's agents, creates and links the channel immediately", async () => {
    const ada = makeMember({ name: "ada", agentId: "a_ada", sessionId: "s_ada" });
    const rook = makeMember({ name: "rook", agentId: "a_rook", sessionId: "s_rook" });
    const outsider = makeMember({ name: "outsider", agentId: "a_out", sessionId: "s_out" });

    const harness = makeHarness({
      members: [ada, rook, outsider],
      threads: [{ name: "general", members: ["ada"], lastAt: null }],
    });

    let currentLinks: ProjectIntegrationRuntimeLink[] = [
      makeLink(NEXUS_THREAD_LINK_KIND, "general"),
      makeLink(NEXUS_AGENT_LINK_KIND, "a_ada", "ada"),
      makeLink(NEXUS_AGENT_LINK_KIND, "a_rook", "rook"),
    ];

    let rerenderView: () => void = () => {};
    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(async (input) => {
        const added = makeLink(NEXUS_THREAD_LINK_KIND, input.targetId, input.targetId);
        currentLinks = [...currentLinks, added];
        rerenderView();
        return {
          status: "committed" as const,
          receipt: {
            id: added.id,
            kind: input.kind,
            source: input.source,
            targetId: input.targetId,
            role: "member",
            createdAt: 1,
            updatedAt: 1,
          },
        };
      }),
      remove: vi.fn(),
    };

    const renderView = () => (
      <ProjectWidgetManagerContext.Provider
        value={{ linkId: null, menuItems: new Map(), status: null, compactRows: true }}
      >
        <ProjectNexusIntegrationView
          mode="summary"
          projectId="proj-1"
          runtimeLinks={currentLinks}
          selectedId={null}
          onSelect={vi.fn()}
          runtimeLinkActions={actions}
          ui={harness.ui}
        />
      </ProjectWidgetManagerContext.Provider>
    );

    const view = render(renderView());
    rerenderView = () => view.rerender(renderView());

    // Compact home rail rows omit the `...` Unlink button while keeping CHANNELS +.
    expect(screen.queryByRole("button", { name: /Actions for/i })).toBeNull();
    const addBtn = screen.getByTestId("project-channels-add");
    expect(addBtn.getAttribute("aria-label")).toBe("New channel");

    fireEvent.click(addBtn);

    const dialog = await screen.findByRole("dialog", { name: "New channel" });
    // Only project agents are selectable; unrelated gateway agents are excluded.
    expect(within(dialog).getByRole("option", { name: /ada/i })).toBeTruthy();
    expect(within(dialog).getByRole("option", { name: /rook/i })).toBeTruthy();
    expect(within(dialog).queryByRole("option", { name: /outsider/i })).toBeNull();

    fireEvent.change(within(dialog).getByLabelText("Channel name"), {
      target: { value: "sprint-sync" },
    });
    fireEvent.click(within(dialog).getByRole("option", { name: /rook/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    await waitFor(() => {
      expect(harness.createThread).toHaveBeenCalledWith("sprint-sync", ["rook"], {
        expectedGatewayUrl: GATEWAY,
        open: false,
      });
    });
    expect(actions.add).toHaveBeenCalledWith({
      kind: NEXUS_THREAD_LINK_KIND,
      source: GATEWAY,
      targetId: "sprint-sync",
      metadata: { label: "sprint-sync" },
    });

    // Newly created channel shows immediately under the project's CHANNELS list.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /#sprint-sync/i })).toBeTruthy();
    });
  });

  it("does not link a channel when gateway creation fails", async () => {
    const ada = makeMember({ name: "ada", agentId: "a_ada", sessionId: "s_ada" });
    const harness = makeHarness({ members: [ada], threads: [] });
    harness.createThread.mockRejectedValueOnce(new Error("channel already exists"));

    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(),
      remove: vi.fn(),
    };

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_ada", "ada")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    // Channels heading + button is still available when project has 0 channels yet.
    fireEvent.click(screen.getByTestId("project-channels-add"));
    const dialog = await screen.findByRole("dialog", { name: "New channel" });
    fireEvent.change(within(dialog).getByLabelText("Channel name"), {
      target: { value: "dup" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    expect(await within(dialog).findByText("channel already exists")).toBeTruthy();
    expect(actions.add).not.toHaveBeenCalled();
  });

  it("opens the existing agent context menu (exact actions and order) on right-click in AGENTS and runs rename/kill/delete", async () => {
    const rook = makeMember({ name: "rook", agentId: "a_rook", sessionId: "s_rook" });
    const harness = makeHarness({ members: [rook], threads: [] });

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_rook", "rook")]}
        selectedId={null}
        onSelect={vi.fn()}
        ui={harness.ui}
      />,
    );

    const row = screen.getByRole("button", { name: /^rook,/i });
    fireEvent.contextMenu(row);

    const items = await screen.findAllByRole("menuitem");
    expect(items.map((el) => el.textContent?.trim())).toEqual([
      "Rename agent",
      "Kill runtime",
      "Delete agent…",
    ]);
    expect(items[2]?.getAttribute("data-variant")).toBe("destructive");

    // 1. Rename agent
    fireEvent.click(items[0]!);
    const input = await screen.findByLabelText("Rename rook");
    fireEvent.change(input, { target: { value: "rook-2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(harness.renameAgent).toHaveBeenCalledWith("a_rook", "rook", "rook-2");
    });

    // 2. Kill runtime
    fireEvent.contextMenu(screen.getByRole("button", { name: /^rook,/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Kill runtime" }));
    fireEvent.click(await screen.findByRole("button", { name: "Kill runtime" }));
    await waitFor(() => {
      expect(harness.killAgent).toHaveBeenCalledWith("a_rook");
    });

    // 3. Delete agent…
    fireEvent.contextMenu(screen.getByRole("button", { name: /^rook,/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete agent…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete agent" }));
    await waitFor(() => {
      expect(harness.deleteAgent).toHaveBeenCalledWith("a_rook", "rook");
    });
  });

  it("does not open the agent context menu when the gateway is offline", () => {
    const rook = makeMember({ name: "rook", agentId: "a_rook", sessionId: "s_rook" });
    const harness = makeHarness({
      members: [rook],
      threads: [],
      connected: false,
      gatewayOffline: true,
    });

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_rook", "rook")]}
        selectedId={null}
        onSelect={vi.fn()}
        ui={harness.ui}
      />,
    );

    const row = screen.getByRole("button", { name: /^rook,/i });
    fireEvent.contextMenu(row);
    expect(screen.queryByRole("menuitem", { name: "Rename agent" })).toBeNull();
  });
});
