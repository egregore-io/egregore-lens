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
  gatewayUrl = GATEWAY,
  sourceEpoch = 1,
  rosterEpoch = sourceEpoch,
  onRefresh,
}: {
  members?: NexusMember[];
  threads?: NexusThread[];
  connected?: boolean;
  gatewayOffline?: boolean;
  gatewayUrl?: string;
  sourceEpoch?: number;
  rosterEpoch?: number | null;
  onRefresh?: () => Promise<void> | void;
}) {
  let snapshot: NexusSnapshot = {
    status: { configured: true, connected, gatewayUrl },
    gatewayOffline,
    loading: false,
    members,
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
  const refresh = vi.fn(async () => {
    await onRefresh?.();
  });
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
      refresh,
    },
    conversationRows: async () => [],
    createThread,
    renameAgent,
    killAgent,
    deleteAgent,
  };

  return {
    ui,
    setSnapshot,
    refresh,
    createThread,
    renameAgent,
    killAgent,
    deleteAgent,
  };
}

describe("project rail CHANNELS + and AGENTS context menu", () => {
  it("shows + on CHANNELS heading, limits member choices to the project's agents, creates and links the channel immediately", async () => {
    const firstAgent = makeMember({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" });
    const lifecycleAgent = makeMember({ name: "rover", agentId: "a_rover", sessionId: "s_rover" });
    const outsider = makeMember({ name: "outsider", agentId: "a_out", sessionId: "s_out" });

    const harness = makeHarness({
      members: [firstAgent, lifecycleAgent, outsider],
      threads: [{ name: "general", members: ["alpha"], lastAt: null }],
    });

    let currentLinks: ProjectIntegrationRuntimeLink[] = [
      makeLink(NEXUS_THREAD_LINK_KIND, "general"),
      makeLink(NEXUS_AGENT_LINK_KIND, "a_alpha", "alpha"),
      makeLink(NEXUS_AGENT_LINK_KIND, "a_rover", "rover"),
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
      expect(harness.createThread).toHaveBeenCalledWith("sprint-sync", ["rover"], {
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
    const firstAgent = makeMember({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" });
    const harness = makeHarness({ members: [firstAgent], threads: [] });
    harness.createThread.mockRejectedValueOnce(new Error("channel already exists"));

    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(),
      remove: vi.fn(),
    };

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_alpha", "alpha")]}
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
    const lifecycleAgent = makeMember({ name: "rover", agentId: "a_rover", sessionId: "s_rover" });
    const harness = makeHarness({ members: [lifecycleAgent], threads: [] });

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_rover", "rover")]}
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
    const input = await screen.findByLabelText("Rename rover");
    fireEvent.change(input, { target: { value: "rover-2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(harness.renameAgent).toHaveBeenCalledWith("a_rover", "rover", "rover-2");
    });

    // 2. Kill runtime
    fireEvent.contextMenu(screen.getByRole("button", { name: /^rook,/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Kill runtime" }));
    fireEvent.click(await screen.findByRole("button", { name: "Kill runtime" }));
    await waitFor(() => {
      expect(harness.killAgent).toHaveBeenCalledWith("a_rover");
    });

    // 3. Delete agent…
    fireEvent.contextMenu(screen.getByRole("button", { name: /^rook,/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete agent…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete agent" }));
    await waitFor(() => {
      expect(harness.deleteAgent).toHaveBeenCalledWith("a_rover", "rover");
    });
  });

  it("does not open the agent context menu when the gateway is offline", () => {
    const lifecycleAgent = makeMember({ name: "rover", agentId: "a_rover", sessionId: "s_rover" });
    const harness = makeHarness({
      members: [lifecycleAgent],
      threads: [],
      connected: false,
      gatewayOffline: true,
    });

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_rover", "rover")]}
        selectedId={null}
        onSelect={vi.fn()}
        ui={harness.ui}
      />,
    );

    const row = screen.getByRole("button", { name: /^rook,/i });
    fireEvent.contextMenu(row);
    expect(screen.queryByRole("menuitem", { name: "Rename agent" })).toBeNull();
  });

  it("retires an open New channel draft on connected A->B Gateway replacement (zero calls on B) and resets cleanly for fresh B", async () => {
    const GATEWAY_B = "http://127.0.0.1:4200";
    const firstAgentOnA = makeMember({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" });
    const boB = makeMember({ name: "bo", agentId: "a_bo", sessionId: "s_bo" });
    const harness = makeHarness({ members: [firstAgentOnA], threads: [], gatewayUrl: GATEWAY, sourceEpoch: 1 });
    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(async (input) => ({
        status: "committed" as const,
        receipt: {
          id: `link-${input.targetId}`,
          kind: input.kind,
          source: input.source,
          targetId: input.targetId,
          role: "member",
          createdAt: 1,
          updatedAt: 1,
        },
      })),
      remove: vi.fn(),
    };

    const linkA = makeLink(NEXUS_AGENT_LINK_KIND, "a_alpha", "alpha");
    const linkB: ProjectIntegrationRuntimeLink = {
      ...makeLink(NEXUS_AGENT_LINK_KIND, "a_bo", "bo"),
      source: GATEWAY_B,
    };

    const view = render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[linkA, linkB]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    // Open draft on Gateway A and fill out name + member selection.
    fireEvent.click(screen.getByTestId("project-channels-add"));
    const dialogA = await screen.findByRole("dialog", { name: "New channel" });
    fireEvent.change(within(dialogA).getByLabelText("Channel name"), {
      target: { value: "draft-on-a" },
    });
    fireEvent.click(within(dialogA).getByRole("option", { name: /ada/i }));

    // Replace connected Gateway A -> connected Gateway B without going offline.
    harness.setSnapshot({
      status: { configured: true, connected: true, gatewayUrl: GATEWAY_B },
      members: [boB],
      threads: [],
      sourceEpoch: 2,
      rosterEpoch: 2,
    });

    // Draft opened on A retires immediately with zero create/link calls.
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "New channel" })).toBeNull();
    });
    expect(harness.createThread).not.toHaveBeenCalled();
    expect(actions.add).not.toHaveBeenCalled();

    // Fresh open on Gateway B starts clean (no stale name or A selection) and succeeds on B.
    fireEvent.click(screen.getByTestId("project-channels-add"));
    const dialogB = await screen.findByRole("dialog", { name: "New channel" });
    expect((within(dialogB).getByLabelText("Channel name") as HTMLInputElement).value).toBe("");
    expect(within(dialogB).queryByRole("option", { name: /ada/i })).toBeNull();
    expect(within(dialogB).getByRole("option", { name: /bo/i })).toBeTruthy();

    fireEvent.change(within(dialogB).getByLabelText("Channel name"), {
      target: { value: "fresh-b" },
    });
    fireEvent.click(within(dialogB).getByRole("option", { name: /bo/i }));
    fireEvent.click(within(dialogB).getByRole("button", { name: "Create channel" }));

    await waitFor(() => {
      expect(harness.createThread).toHaveBeenCalledWith("fresh-b", ["bo"], {
        expectedGatewayUrl: GATEWAY_B,
        open: false,
      });
    });
    expect(actions.add).toHaveBeenCalledWith({
      kind: NEXUS_THREAD_LINK_KIND,
      source: GATEWAY_B,
      targetId: "fresh-b",
      metadata: { label: "fresh-b" },
    });
    view.unmount();
  });

  it("refuses submit when a selected agent was unlinked before submission", async () => {
    const firstAgent = makeMember({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" });
    const lifecycleAgent = makeMember({ name: "rover", agentId: "a_rover", sessionId: "s_rover" });
    const harness = makeHarness({ members: [firstAgent, lifecycleAgent], threads: [] });
    const actions: ProjectRuntimeLinkActions = { add: vi.fn(), remove: vi.fn() };

    const view = render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[
          makeLink(NEXUS_AGENT_LINK_KIND, "a_alpha", "alpha"),
          makeLink(NEXUS_AGENT_LINK_KIND, "a_rover", "rover"),
        ]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    fireEvent.click(screen.getByTestId("project-channels-add"));
    const dialog = await screen.findByRole("dialog", { name: "New channel" });
    fireEvent.change(within(dialog).getByLabelText("Channel name"), {
      target: { value: "stale-member" },
    });
    fireEvent.click(within(dialog).getByRole("option", { name: /rook/i }));

    // Unlink rover from the project while modal is still open.
    view.rerender(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_alpha", "alpha")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));
    expect(await within(dialog).findByText(/no longer linked/i)).toBeTruthy();
    expect(harness.createThread).not.toHaveBeenCalled();
    expect(actions.add).not.toHaveBeenCalled();
  });

  it("distinguishes channel-created-link-failed and offers link-only recovery without a second create", async () => {
    const firstAgent = makeMember({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" });
    const harness = makeHarness({ members: [firstAgent], threads: [] });
    const add = vi
      .fn()
      .mockResolvedValueOnce({
        status: "refused" as const,
        code: "unavailable" as const,
        message: "storage busy",
      })
      .mockResolvedValueOnce({
        status: "committed" as const,
        receipt: {
          id: "link-ops",
          kind: NEXUS_THREAD_LINK_KIND,
          source: GATEWAY,
          targetId: "ops",
          role: "member",
          createdAt: 1,
          updatedAt: 1,
        },
      });
    const actions: ProjectRuntimeLinkActions = { add, remove: vi.fn() };

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_alpha", "alpha")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    fireEvent.click(screen.getByTestId("project-channels-add"));
    const dialog = await screen.findByRole("dialog", { name: "New channel" });
    fireEvent.change(within(dialog).getByLabelText("Channel name"), {
      target: { value: "ops" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    // Modal closes (channel exists on Nexus), notice distinguishes created vs link-failed and offers Link #ops.
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "New channel" })).toBeNull();
    });
    expect(screen.getByText(/Created #ops on Nexus, but linking it to this project failed/i)).toBeTruthy();
    const retryBtn = screen.getByRole("button", { name: "Link #ops" });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(add).toHaveBeenCalledTimes(2);
    });
    // Recovery ONLY retried linking — createThread was NEVER called a second time.
    expect(harness.createThread).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Link #ops" })).toBeNull();
  });

  it("retires held agent rename and lifecycle dialogs when Gateway source epoch changes", async () => {
    const lifecycleAgent = makeMember({ name: "rover", agentId: "a_rover", sessionId: "s_rover" });
    const harness = makeHarness({ members: [lifecycleAgent], threads: [], sourceEpoch: 1 });

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_rover", "rover")]}
        selectedId={null}
        onSelect={vi.fn()}
        ui={harness.ui}
      />,
    );

    fireEvent.contextMenu(screen.getByRole("button", { name: /^rook,/i }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Kill runtime" }));
    expect(await screen.findByRole("button", { name: "Kill runtime" })).toBeTruthy();

    // Gateway restarts / authority changes -> held confirmation retires immediately.
    harness.setSnapshot({ sourceEpoch: 2, rosterEpoch: null });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Kill runtime" })).toBeNull();
    });
    expect(harness.killAgent).not.toHaveBeenCalled();
  });

  it("blocks new channel creates and agent actions during same-URL authority handoff until the replacement roster is current", async () => {
    const firstAgent = makeMember({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" });
    const grace = makeMember({ name: "grace", agentId: "a_grace", sessionId: "s_grace" });
    const harness = makeHarness({
      members: [firstAgent],
      threads: [],
      sourceEpoch: 1,
      rosterEpoch: 1,
    });
    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(async (input) => ({
        status: "committed" as const,
        receipt: {
          id: `link-${input.targetId}`,
          kind: NEXUS_THREAD_LINK_KIND,
          source: input.source,
          targetId: input.targetId,
          role: "member",
          createdAt: 1,
          updatedAt: 1,
        },
      })),
      remove: vi.fn(),
    };

    const { rerender } = render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_alpha", "alpha")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    // Same-URL authority handoff (announceAuthority / noteAuthorityChange):
    // sourceEpoch advances and rosterEpoch clears to null while old status & members stay visible.
    harness.setSnapshot({ sourceEpoch: 2, rosterEpoch: null });

    const addBtn = screen.getByTestId("project-channels-add") as HTMLButtonElement;
    await waitFor(() => {
      expect(addBtn.disabled).toBe(true);
    });
    fireEvent.click(addBtn);
    expect(screen.queryByRole("dialog", { name: "New channel" })).toBeNull();
    expect(harness.createThread).not.toHaveBeenCalled();

    // Agent context menu is also withheld during authority handoff.
    fireEvent.contextMenu(screen.getByRole("button", { name: /^ada,/i }));
    expect(screen.queryByRole("menuitem", { name: "Rename agent" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Kill runtime" })).toBeNull();

    // Once replacement authority publishes its fresh roster (rosterEpoch === sourceEpoch), create works on the new roster.
    harness.setSnapshot({ members: [grace], sourceEpoch: 2, rosterEpoch: 2 });
    rerender(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_grace", "grace")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    await waitFor(() => {
      expect((screen.getByTestId("project-channels-add") as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId("project-channels-add"));
    const dialog = await screen.findByRole("dialog", { name: "New channel" });
    expect(within(dialog).getByRole("option", { name: /grace/i })).toBeTruthy();
    expect(within(dialog).queryByRole("option", { name: /ada/i })).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Channel name"), {
      target: { value: "fresh-roster" },
    });
    fireEvent.click(within(dialog).getByRole("option", { name: /grace/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    await waitFor(() => {
      expect(harness.createThread).toHaveBeenCalledWith("fresh-roster", ["grace"], {
        expectedGatewayUrl: GATEWAY,
        open: false,
      });
    });
  });

  it("does not call runtimeLinkActions.add when a deferred createThread resolves after the rail unmounts", async () => {
    const firstAgent = makeMember({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" });
    const harness = makeHarness({ members: [firstAgent], threads: [] });
    let resolveCreate!: () => void;
    harness.createThread.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const actions: ProjectRuntimeLinkActions = {
      add: vi.fn(),
      remove: vi.fn(),
    };

    const { unmount } = render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_alpha", "alpha")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    fireEvent.click(screen.getByTestId("project-channels-add"));
    const dialog = await screen.findByRole("dialog", { name: "New channel" });
    fireEvent.change(within(dialog).getByLabelText("Channel name"), {
      target: { value: "deferred-ops" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    await waitFor(() => {
      expect(harness.createThread).toHaveBeenCalledTimes(1);
    });

    // Simulate collapsing the project row on Projects Home before Gateway replies.
    unmount();

    resolveCreate();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(actions.add).not.toHaveBeenCalled();
  });

  it("refuses link-only recovery without linking or recreating when the channel was deleted or renamed on the same Gateway", async () => {
    const firstAgent = makeMember({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" });
    let removedOnGateway = false;
    const harness = makeHarness({
      members: [firstAgent],
      threads: [],
      onRefresh: () => {
        if (removedOnGateway) {
          harness.setSnapshot({ threads: [] });
        }
      },
    });
    const add = vi.fn().mockResolvedValueOnce({
      status: "refused" as const,
      code: "unavailable" as const,
      message: "storage busy",
    });
    const actions: ProjectRuntimeLinkActions = { add, remove: vi.fn() };

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_alpha", "alpha")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    fireEvent.click(screen.getByTestId("project-channels-add"));
    const dialog = await screen.findByRole("dialog", { name: "New channel" });
    fireEvent.change(within(dialog).getByLabelText("Channel name"), {
      target: { value: "ephemeral" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Link #ephemeral" })).toBeTruthy();
    });
    expect(add).toHaveBeenCalledTimes(1);
    expect(harness.createThread).toHaveBeenCalledTimes(1);

    // Channel is deleted or renamed elsewhere on the same Gateway before retry.
    removedOnGateway = true;
    fireEvent.click(screen.getByRole("button", { name: "Link #ephemeral" }));

    await waitFor(() => {
      expect(screen.getByText(/#ephemeral is no longer on this Gateway/i)).toBeTruthy();
    });
    expect(harness.refresh).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(1);
    expect(harness.createThread).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Link #ephemeral" })).toBeNull();
  });

  it("does not surface C35 retired(committed: true) as a definite link failure on retry", async () => {
    const firstAgent = makeMember({ name: "alpha", agentId: "a_alpha", sessionId: "s_alpha" });
    const harness = makeHarness({ members: [firstAgent], threads: [] });
    const add = vi
      .fn()
      .mockResolvedValueOnce({
        status: "refused" as const,
        code: "unavailable" as const,
        message: "storage busy",
      })
      .mockResolvedValueOnce({
        status: "refused" as const,
        code: "retired" as const,
        committed: true,
        message: "The link was written, but this project view was closed before the result returned.",
      });
    const actions: ProjectRuntimeLinkActions = { add, remove: vi.fn() };

    render(
      <ProjectNexusIntegrationView
        mode="summary"
        projectId="proj-1"
        runtimeLinks={[makeLink(NEXUS_AGENT_LINK_KIND, "a_alpha", "alpha")]}
        selectedId={null}
        onSelect={vi.fn()}
        runtimeLinkActions={actions}
        ui={harness.ui}
      />,
    );

    fireEvent.click(screen.getByTestId("project-channels-add"));
    const dialog = await screen.findByRole("dialog", { name: "New channel" });
    fireEvent.change(within(dialog).getByLabelText("Channel name"), {
      target: { value: "committed-retired" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    const retryBtn = await screen.findByRole("button", { name: "Link #committed-retired" });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(add).toHaveBeenCalledTimes(2);
    });
    const notice = screen.getByRole("status");
    expect(notice.textContent).toMatch(/The link was saved/i);
    expect(screen.queryByText(/linking it to this project failed/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Link #committed-retired" })).toBeNull();
    expect(harness.createThread).toHaveBeenCalledTimes(1);
  });
});
