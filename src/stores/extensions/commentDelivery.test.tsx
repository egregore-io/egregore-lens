// @vitest-environment jsdom
// The host's comment delivery for one project (C40 "Sending to an agent"):
// which links are targets, how they are named, the explicit assignee
// preselection, and that a send goes to the link's own provider with the
// host-stamped provider id. The registry and runtime are faked; the hook is real.
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import type { ProjectIntegrationRuntimeLink } from "@/ports";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";

const { registry, runtimeStub } = vi.hoisted(() => ({
  registry: { integrations: [] as unknown[], revision: 0, listeners: new Set<() => void>() },
  runtimeStub: { get: vi.fn(), getManager: vi.fn(), relinkRuntimeLink: vi.fn(), present: true },
}));

vi.mock("./extensionHost", () => ({
  listRegisteredProjectIntegrations: () => registry.integrations,
  registeredExtensionsRevision: () => registry.revision,
  subscribeRegisteredExtensions: (listener: () => void) => {
    registry.listeners.add(listener);
    return () => registry.listeners.delete(listener);
  },
}));

vi.mock("@/runtime", () => {
  const runtime = { projects: {
    get: (id: string) => runtimeStub.get(id),
    getManager: (id: string) => runtimeStub.getManager(id),
    relinkRuntimeLink: (...args: unknown[]) => runtimeStub.relinkRuntimeLink(...args),
  } };
  return { useLensRuntimeOptional: () => (runtimeStub.present ? runtime : null) };
});

import { NO_AGENT_REASON, NO_PROJECT_REASON, NO_PROVIDER_REASON, useProjectCommentDelivery } from "./commentDelivery";
import { resolveCommentRecipients } from "@/ui/features/comments/sendComment";

function link(id: string, overrides: Partial<ProjectRuntimeLink> = {}): ProjectRuntimeLink {
  return {
    id,
    project_id: "p1",
    kind: "nexus-agent",
    source: "http://127.0.0.1:4100",
    target_id: `a_${id}`,
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: { label: `stored-${id}` },
    provider_id: "lens.nexus",
    integration_id: "nexus",
    ...overrides,
  };
}

function provider(
  id = "lens.nexus",
  send = vi.fn(async () => ({ status: "accepted" as const, messageId: "m_1" })),
  rows: (links: readonly ProjectIntegrationRuntimeLink[]) => Array<{
    linkId: string;
    label: string;
    state: "online" | "offline" | "unavailable" | "unresolved";
    agentId?: string;
  }> = (links) =>
    links.map((item) => ({ linkId: item.id, label: `live-${item.target_id}`, state: "online" as const })),
) {
  return {
    send,
    entry: {
      extension: { id, name: "Nexus" },
      integration: {
        id: "nexus",
        fleetDeclaration: { kinds: ["nexus-agent"], label: "Nexus agent" },
        fleet: {
          getSnapshot: rows,
          subscribe: () => () => undefined,
          refresh: async (links: readonly ProjectIntegrationRuntimeLink[]) => rows(links),
        },
        commentDelivery: { send },
      },
    },
  };
}

beforeEach(() => {
  registry.integrations = [];
  registry.revision += 1;
  runtimeStub.present = true;
  runtimeStub.get.mockReset();
  runtimeStub.getManager.mockReset().mockResolvedValue(null);
  runtimeStub.relinkRuntimeLink.mockReset().mockResolvedValue({ updated: false, link: null });
});

afterEach(cleanup);

function renderDelivery(props: Parameters<typeof useProjectCommentDelivery>[0]) {
  return renderHook((current: typeof props) => useProjectCommentDelivery(current), { initialProps: props });
}

describe("useProjectCommentDelivery", () => {
  it("offers the project's linked agents of the provider's Fleet kinds, named by its Fleet", async () => {
    const nexus = provider();
    registry.integrations = [nexus.entry];
    runtimeStub.get.mockResolvedValue({
      project: { id: "p1" },
      runtime_links: [
        link("t"),
        link("thread", { kind: "nexus-thread", target_id: "ops" }),
        link("legacy", { source: null }),
        link("foreign", { provider_id: "lens.other", integration_id: "nexus" }),
        link("other-project", { project_id: "p2" }),
      ],
    });
    const { result } = renderDelivery({ projectId: "p1" });
    await waitFor(() => expect(result.current?.targets).toHaveLength(1));
    expect(result.current!.targets[0]).toEqual({
      linkId: "t",
      label: "live-a_t",
      recipient: { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_t" },
      state: "online",
    });
    expect(result.current!.unavailableReason).toBeNull();
  });

  it("falls back to the stored label and an unknown state when the Fleet has no row", async () => {
    const nexus = provider(undefined, undefined, () => []);
    registry.integrations = [nexus.entry];
    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("t")] });
    const { result } = renderDelivery({ projectId: "p1" });
    await waitFor(() => expect(result.current?.targets).toHaveLength(1));
    expect(result.current!.targets[0]).toMatchObject({ label: "stored-t", state: "unavailable" });
  });

  it("falls back to the stored link label when the Fleet gives the raw target id as a name", async () => {
    registry.integrations = [provider(undefined, undefined, (links) =>
      links.map((item) => ({ linkId: item.id, label: item.target_id, state: "online" as const })),
    ).entry];
    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("t")] });
    const { result } = renderDelivery({ projectId: "p1" });
    await waitFor(() => expect(result.current?.targets).toHaveLength(1));
    expect(result.current!.targets[0].label).toBe("stored-t");
  });

  it("can name a selected agent from its exact stored link while its provider is absent", async () => {
    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("t")] });
    const { result } = renderDelivery({ projectId: "p1" });
    await waitFor(() => expect(result.current?.loading).toBe(false));
    const recipient = { projectId: "p1", kind: "nexus-agent", source: "http://127.0.0.1:4100", targetId: "a_t" };
    expect(result.current!.targets).toEqual([]);
    expect(result.current!.storedRecipientLabel?.(recipient)).toBe("stored-t");
    expect(result.current!.storedRecipientLabel?.({ ...recipient, source: "another-gateway" })).toBeNull();
  });

  it("routes a decision to the requesting agent and never substitutes the manager for a missing or non-agent request", async () => {
    registry.integrations = [provider().entry];
    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("t"), link("b")] });
    const request = (id: string, kind = "agent") => ({ projectId: "p1", decisionAsker: { kind, id } });
    const { result, rerender } = renderDelivery(request("a_b"));
    await waitFor(() => expect(result.current?.ownerLinkId).toBe("b"));
    rerender(request("a_t"));
    expect(result.current?.ownerLinkId).toBe("t");
    rerender(request("live-a_b"));
    expect(result.current?.ownerLinkId).toBe("b");
    rerender(request("a_b", "person"));
    expect(result.current?.ownerLinkId).toBeNull();
  });

  it("matches exact agent id, resolves unique legacy live names, and rejects whitespace or stale explicit ids", async () => {
    registry.integrations = [provider().entry];
    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("t"), link("b")] });
    const { result, rerender } = renderDelivery({ projectId: "p1", assigneeId: "a_b" });
    await waitFor(() => expect(result.current?.targets).toHaveLength(2));
    expect(result.current!.ownerLinkId).toBe("b");
    rerender({ projectId: "p1", assigneeId: " a_b " });
    expect(result.current!.ownerLinkId).toBeNull();
    rerender({ projectId: "p1", assigneeId: "a_gone" });
    expect(result.current!.ownerLinkId).toBeNull();
    rerender({ projectId: "p1", assigneeId: "live-a_b" });
    expect(result.current!.ownerLinkId).toBe("b");
    rerender({ projectId: "p1", assigneeId: "" });
    expect(result.current!.ownerLinkId).toBeNull();
  });

  it("matches exact unambiguous ids, fails closed on duplicates, and resolves unique legacy names", async () => {
    registry.integrations = [provider().entry];
    runtimeStub.get.mockResolvedValue({
      project: { id: "p1" },
      runtime_links: [
        link("t"),
        link("b"),
        link("dup-1", { target_id: "a_dup", source: "http://127.0.0.1:4100" }),
        link("dup-2", { target_id: "a_dup", source: "http://127.0.0.1:4200" }),
      ],
    });
    const { result, rerender } = renderDelivery({ projectId: "p1", assigneeId: "a_b" });
    await waitFor(() => expect(result.current?.targets).toHaveLength(4));
    expect(result.current!.ownerLinkId).toBe("b");
    expect(result.current).not.toHaveProperty("askerLinkId");
    rerender({ projectId: "p1", assigneeId: " a_b " });
    expect(result.current!.ownerLinkId).toBeNull();
    rerender({ projectId: "p1", assigneeId: "live-a_b" });
    expect(result.current!.ownerLinkId).toBe("b");
    rerender({ projectId: "p1", assigneeId: "a_dup" });
    expect(result.current!.ownerLinkId).toBeNull();
    rerender({ projectId: "p1", assigneeId: "live-a_dup" });
    expect(result.current!.ownerLinkId).toBeNull();
    rerender({ projectId: "p1", assigneeId: "" });
    expect(result.current!.ownerLinkId).toBeNull();
  });

  const manager = {
    project_id: "p1",
    status: "set",
    link: { link_row_id: "pm", kind: "nexus-agent", source: link("pm").source, target_id: "a_pm" },
  };

  it("waits for the project's first designation read and keeps its choices during refresh", async () => {
    registry.integrations = [provider().entry];
    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("pm")] });
    let finishRead!: (value: typeof manager | null) => void;
    runtimeStub.getManager.mockImplementation(() => new Promise(resolve => { finishRead = resolve; }));
    const { result, rerender } = renderDelivery({ projectId: "p1" });
    await act(async () => {});
    expect(result.current?.loading).toBe(true);
    await act(async () => finishRead(manager));
    expect(result.current).toMatchObject({ loading: false, projectManagerLinkId: "pm" });

    await act(async () => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p1" } }));
    });
    expect(result.current).toMatchObject({ loading: false, projectManagerLinkId: "pm" });
    await act(async () => finishRead(null));
    expect(result.current).toMatchObject({ loading: false, projectManagerLinkId: null });

    runtimeStub.getManager.mockRejectedValue(new Error("manager unavailable"));
    rerender({ projectId: "p2" });
    expect(result.current?.loading).toBe(true);
    await waitFor(() => expect(result.current?.loading).toBe(false));
    rerender({ projectId: null });
    expect(result.current?.loading).toBe(false);
  });

  it("refreshes the exact designated link and drops it after unlink, even if the agent was relinked", async () => {
    registry.integrations = [provider().entry];
    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("pm")] });
    runtimeStub.getManager.mockResolvedValue(manager);
    const { result } = renderDelivery({ projectId: "p1" });
    await waitFor(() => expect(result.current?.projectManagerLinkId).toBe("pm"));
    expect(runtimeStub.getManager).toHaveBeenCalledWith("p1");

    runtimeStub.get.mockResolvedValue({
      project: { id: "p1" },
      runtime_links: [link("replacement", { target_id: "a_pm" })],
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p1" } }));
    });
    expect(result.current!.targets.map((target) => target.linkId)).toEqual(["replacement"]);
    expect(result.current!.projectManagerLinkId).toBeNull();
  });

  it.each([
    ["another project", { ...manager, project_id: "p2" }],
    ["dangling", { ...manager, status: "dangling" }],
    ["vacated", { ...manager, status: "unset", link: null, vacated_from_row_id: "pm" }],
    ["changed kind", { ...manager, link: { ...manager.link, kind: "nexus-thread" } }],
    ["changed source", { ...manager, link: { ...manager.link, source: "other" } }],
    ["changed target", { ...manager, link: { ...manager.link, target_id: "other" } }],
  ])("leaves the manager target empty (%s)", async (_name, state) => {
    registry.integrations = [provider().entry];
    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("pm")] });
    runtimeStub.getManager.mockResolvedValue(state);
    const { result } = renderDelivery({ projectId: "p1" });
    await waitFor(() => expect(result.current?.targets).toHaveLength(1));
    expect(result.current!.projectManagerLinkId).toBeNull();
  });

  it("retains the other delivery choices when the project manager read fails", async () => {
    registry.integrations = [provider().entry];
    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("pm")] });
    runtimeStub.getManager.mockRejectedValue(new Error("manager unavailable"));
    const { result } = renderDelivery({ projectId: "p1", assigneeId: "a_pm" });
    await waitFor(() => expect(result.current?.ownerLinkId).toBe("pm"));
    expect(result.current!.projectManagerLinkId).toBeNull();
  });

  it("says why there is nothing to send to", async () => {
    const none = renderDelivery({ projectId: null });
    expect(none.result.current!.unavailableReason).toBe(NO_PROJECT_REASON);

    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("t")] });
    const noProvider = renderDelivery({ projectId: "p1" });
    await act(async () => {});
    expect(noProvider.result.current!.unavailableReason).toBe(NO_PROVIDER_REASON);

    registry.integrations = [provider().entry];
    registry.revision += 1;
    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [] });
    const noAgent = renderDelivery({ projectId: "p1" });
    await act(async () => {});
    expect(noAgent.result.current!.unavailableReason).toBe(NO_AGENT_REASON);

    runtimeStub.present = false;
    expect(renderDelivery({ projectId: "p1" }).result.current).toBeNull();
  });

  it("sends through the link's own provider and stamps the provider id itself", async () => {
    const nexus = provider("lens.nexus", vi.fn(async () => ({ status: "accepted" as const, messageId: "m_9" })));
    registry.integrations = [nexus.entry];
    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("t")] });
    const { result } = renderDelivery({ projectId: "p1" });
    await waitFor(() => expect(result.current?.targets).toHaveLength(1));

    const outcome = await result.current!.send(result.current!.targets[0], {
      text: "[lens] Comment on T-1",
      key: "lens-comment:snap-1",
    });

    expect(outcome).toEqual({ status: "accepted", providerId: "lens.nexus", messageId: "m_9" });
    expect(nexus.send).toHaveBeenCalledWith({
      link: link("t"),
      message: "[lens] Comment on T-1",
      idempotencyKey: "lens-comment:snap-1",
    });
  });

  it("refuses a target whose link is gone or changed, and contains a provider throw", async () => {
    const send = vi.fn(async () => {
      throw new Error("boom");
    });
    registry.integrations = [provider("lens.nexus", send as never).entry];
    runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("t")] });
    const { result } = renderDelivery({ projectId: "p1" });
    await waitFor(() => expect(result.current?.targets).toHaveLength(1));
    const target = result.current!.targets[0];

    await expect(result.current!.send(target, { text: "x", key: "k" })).resolves.toMatchObject({ status: "unknown" });
    await expect(
      result.current!.send({ ...target, recipient: { ...target.recipient, source: "http://elsewhere" } }, { text: "x", key: "k" }),
    ).resolves.toEqual({ status: "refused", reason: "This agent is no longer linked to this project." });
    await expect(
      result.current!.send({ ...target, linkId: "gone" }, { text: "x", key: "k" }),
    ).resolves.toMatchObject({ status: "refused" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("never lets a failing project read reach the host", async () => {
    registry.integrations = [provider().entry];
    runtimeStub.get.mockImplementation(() => {
      throw new Error("no projects runtime");
    });
    const { result } = renderDelivery({ projectId: "p1" });
    await act(async () => {});
    expect(result.current!.targets).toEqual([]);
  });

  // (maintainer R1): a projectless task's owner is its assignee by EXACT id only (Operator: no
  // name matching anywhere, no migration); the stored id here is the live agent's.
  it("exposes live roster targets on projectless tasks, resolves the assignee by exact id, and sends directly", async () => {
    const fileOwnerSend = vi.fn(async () => ({ status: "accepted" as const, messageId: "m_direct" }));
    const nexus = provider();
    (nexus.entry.integration.commentDelivery as Record<string, unknown>).fileOwners = {
      getSnapshot: () => [
        { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_triage_live", node: null, label: "triage", state: "online" },
        { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_navigator_live", node: null, label: "navigator", state: "online" },
      ],
      subscribe: () => () => undefined,
      refresh: async () => undefined,
      send: fileOwnerSend,
    };
    registry.integrations = [nexus.entry];

    const { result } = renderDelivery({ projectId: null, assigneeId: "a_triage_live" });
    await waitFor(() => expect(result.current?.rosterTargets).toHaveLength(2));
    expect(result.current!.unavailableReason).toBeNull();
    expect(result.current!.ownerLinkId).toBe(result.current!.rosterTargets![0]!.linkId);

    const outcome = await result.current!.send(result.current!.rosterTargets![0]!, {
      text: "Hello @triage",
      key: "lens-comment:snap-direct",
    });
    expect(outcome).toEqual({ status: "accepted", providerId: "lens.nexus", messageId: "m_direct" });
    expect(fileOwnerSend).toHaveBeenCalledWith({
      gatewayUrl: "http://127.0.0.1:4100",
      agentId: "a_triage_live",
      node: null,
      label: "triage",
      message: "Hello @triage",
      idempotencyKey: "lens-comment:snap-direct",
    });
  });

  it("resolves legacy name owners uniquely on live roster, while stale explicit ids never retarget to namesakes", async () => {
    const nexus = provider();
    (nexus.entry.integration.commentDelivery as Record<string, unknown>).fileOwners = {
      getSnapshot: () => [
        { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_replacement", node: null, label: "triage", state: "online" },
      ],
      subscribe: () => () => undefined,
      refresh: async () => undefined,
      send: vi.fn(),
    };
    registry.integrations = [nexus.entry];

    const { result, rerender } = renderDelivery({ projectId: null, assigneeId: "a_replacement" });
    await waitFor(() => expect(result.current?.rosterTargets).toHaveLength(1));
    const replacement = result.current!.rosterTargets![0]!;
    expect(result.current?.ownerLinkId).toBe(replacement.linkId);

    // Legacy name-only owner resolves uniquely to the live agent.
    rerender({ projectId: null, assigneeId: "triage" });
    expect(result.current?.ownerLinkId).toBe(replacement.linkId);

    // Explicit stale agent id NEVER retargets to a different agent sharing the name.
    rerender({ projectId: null, assigneeId: "a_triage_old" });
    expect(result.current?.ownerLinkId).toBeNull();
  });

  it("decisionAsker resolves headed unlinked roster agents and legacy name owners even inside a project", async () => {
    const nexus = provider("lens.nexus", undefined, (links) =>
      links.map((item) => ({
        linkId: item.id,
        label: String(item.metadata?.label ?? item.target_id),
        state: item.target_id === "a_s_scout_stale" ? ("unavailable" as const) : ("online" as const),
      })),
    );
    (nexus.entry.integration.commentDelivery as Record<string, unknown>).fileOwners = {
      getSnapshot: () => [
        { gatewayUrl: "http://127.0.0.1:4100", agentId: "agt_scout_headed", node: null, label: "scout", state: "online" },
        { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_s_tester_headed", node: null, label: "tester", state: "online" },
      ],
      subscribe: () => () => undefined,
      refresh: async () => undefined,
      send: vi.fn(async () => ({ status: "accepted" as const, messageId: "m_headed" })),
    };
    registry.integrations = [nexus.entry];
    runtimeStub.get.mockResolvedValue({
      project: { id: "p1" },
      runtime_links: [
        link("l-triage", { target_id: "a_s_triage", metadata: { label: "triage" } }),
        // Stale unavailable link for reviewer must not shadow live reviewer in rosterTargets.
        link("l-scout-stale", { target_id: "a_s_scout_stale", metadata: { label: "scout" } }),
      ],
    });

    const { result, rerender } = renderDelivery({
      projectId: "p1",
      decisionAsker: { kind: "agent", id: "scout" },
    });
    await waitFor(() => expect(result.current?.rosterTargets?.length).toBe(2));
    const reviewerRoster = result.current!.rosterTargets!.find((t) => t.direct?.agentId === "agt_scout_headed")!;
    expect(result.current!.ownerLinkId).toBe(reviewerRoster.linkId);
    expect(resolveCommentRecipients(result.current, "what is this? @triage").recipients.map((r) => r.target.label))
      .toEqual(["scout", "triage"]);

    // Unlinked headed agent resolved by exact durable id inside a project too.
    rerender({ projectId: "p1", decisionAsker: { kind: "agent", id: "a_s_tester_headed" } });
    const maintainerRoster = result.current!.rosterTargets!.find((t) => t.direct?.agentId === "a_s_tester_headed")!;
    expect(result.current!.ownerLinkId).toBe(maintainerRoster.linkId);

    // Explicit stale id still fails closed.
    rerender({ projectId: "p1", decisionAsker: { kind: "agent", id: "a_s_nonexistent" } });
    expect(result.current!.ownerLinkId).toBeNull();
  });

  it("heals a stale runtime link once when a Fleet row resolves to a relaunched agentId", async () => {
    const nexus = provider(
      "lens.nexus",
      vi.fn(async () => ({ status: "accepted" as const, messageId: "m_1" })),
      (links) =>
        links.map((item) => ({
          linkId: item.id,
          label: "navigator",
          state: "online" as const,
          agentId: "a_navigator_relaunched",
        })),
    );
    registry.integrations = [nexus.entry];
    runtimeStub.get.mockResolvedValue({
      project: { id: "p1" },
      runtime_links: [link("l-navigator", { target_id: "a_navigator_old", metadata: { label: "navigator" } })],
    });

    const { result } = renderDelivery({ projectId: "p1" });
    await waitFor(() => expect(result.current?.targets).toHaveLength(1));
    await waitFor(() =>
      expect(runtimeStub.relinkRuntimeLink).toHaveBeenCalledWith("p1", "l-navigator", "a_navigator_old", "a_navigator_relaunched"),
    );
    expect(runtimeStub.relinkRuntimeLink).toHaveBeenCalledTimes(1);
  });

  it("a send to a target the roster has since replaced with a same-name agent is refused; no retry resolver exists", async () => {
    let rosterRows = [
      { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_triage_old", node: null, label: "triage", state: "online" as const },
    ];
    let notify: (() => void) | null = null;
    const fileOwnerSend = vi.fn(async () => ({ status: "accepted" as const, messageId: "m_should_not_send" }));
    const nexus = provider("lens.nexus", vi.fn(async () => ({ status: "accepted" as const, messageId: "m_1" })));
    Object.assign(nexus.entry.integration.commentDelivery!, {
      fileOwners: {
        getSnapshot: () => rosterRows,
        subscribe: (listener: () => void) => {
          notify = listener;
          return () => {
            notify = null;
          };
        },
        refresh: async () => undefined,
        send: fileOwnerSend,
      },
    });
    registry.integrations = [nexus.entry];

    const { result } = renderDelivery({ projectId: null });
    await waitFor(() => expect(result.current?.rosterTargets).toHaveLength(1));
    const admittedTarget = result.current!.rosterTargets![0]!;
    expect(admittedTarget.direct?.agentId).toBe("a_triage_old");

    // Roster replaces a_manager_old with same-name a_manager_new while admission is awaiting.
    rosterRows = [
      { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_triage_new", node: null, label: "triage", state: "online" as const },
    ];
    act(() => {
      notify?.();
    });
    await waitFor(() => expect(result.current?.rosterTargets?.[0]?.direct?.agentId).toBe("a_triage_new"));

    // Final send for admitted a_manager_old MUST refuse — never dispatch a_manager_new with old key!
    const outcome = await result.current!.send(admittedTarget, {
      text: "Hello @triage",
      key: "lens-comment:snap-old",
    });
    expect(outcome.status).toBe("refused");
    expect(fileOwnerSend).not.toHaveBeenCalled();
    expect("resolveDirectRetry" in result.current!).toBe(false);
    expect("resolveFileOwnerRetry" in result.current!).toBe(false);
    // Resolved again from the CURRENT delivery, @manager is the new agent.
    const now = resolveCommentRecipients(result.current, "Hello @triage");
    expect(now.recipients.map(({ target }) => target.direct?.agentId)).toEqual(["a_triage_new"]);
  });

  it("retries a transiently failed relink on a later provider refresh within the bounded attempt limit", async () => {
    let notify: (() => void) | null = null;
    const nexus = provider(
      "lens.nexus",
      vi.fn(async () => ({ status: "accepted" as const, messageId: "m_1" })),
      (links) =>
        links.map((item) => ({
          linkId: item.id,
          label: "navigator",
          state: "online" as const,
          agentId: "a_navigator_relaunched",
        })),
    );
    Object.assign(nexus.entry.integration.fleet!, {
      refresh: () => new Promise<void>(() => {}),
      subscribe: (listener: () => void) => {
        notify = listener;
        return () => {
          notify = null;
        };
      },
    });
    registry.integrations = [nexus.entry];
    runtimeStub.get.mockResolvedValue({
      project: { id: "p1" },
      runtime_links: [link("l-navigator", { target_id: "a_navigator_old", metadata: { label: "navigator" } })],
    });
    runtimeStub.relinkRuntimeLink
      .mockRejectedValueOnce(new Error("transient sqlite busy"))
      .mockResolvedValueOnce({ updated: true, link: link("l-navigator", { target_id: "a_navigator_relaunched" }) });

    renderDelivery({ projectId: "p1" });
    await waitFor(() => expect(runtimeStub.relinkRuntimeLink).toHaveBeenCalledTimes(1));

    // Flush the rejection microtask, then trigger a provider refresh to verify retry.
    await act(async () => {
      await Promise.resolve();
      notify?.();
    });
    await waitFor(() => expect(runtimeStub.relinkRuntimeLink).toHaveBeenCalledTimes(2));

    // Once the backend answered cleanly, subsequent refreshes do not replay.
    await act(async () => {
      await Promise.resolve();
      notify?.();
    });
    expect(runtimeStub.relinkRuntimeLink).toHaveBeenCalledTimes(2);
  });

  describe("the delivery follows its providers' change events, so Send resolves fresh", () => {
    it("a linked agent's rename and removal in the Fleet reach the targets without a remount", async () => {
      let fleetRows: Record<string, { label: string; state: "online" }> = {
        "l-bot": { label: "bot", state: "online" },
        "l-analyst": { label: "analyst", state: "online" },
      };
      let notify: (() => void) | null = null;
      const nexus = provider("lens.nexus", undefined, (links) =>
        links.flatMap((item) => {
          const row = fleetRows[item.id];
          return row ? [{ linkId: item.id, label: row.label, state: row.state }] : [];
        }),
      );
      Object.assign(nexus.entry.integration.fleet!, {
        subscribe: (listener: () => void) => {
          notify = listener;
          return () => {
            notify = null;
          };
        },
      });
      registry.integrations = [nexus.entry];
      runtimeStub.get.mockResolvedValue({ project: { id: "p1" }, runtime_links: [link("l-bot"), link("l-analyst")] });

      const { result } = renderDelivery({ projectId: "p1" });
      await waitFor(() => expect(result.current?.targets.map((target) => target.label)).toEqual(["bot", "analyst"]));
      expect(resolveCommentRecipients(result.current, "@bot look").recipients.map(({ target }) => target.linkId))
        .toEqual(["l-bot"]);

      // Renamed in the Fleet: the next Send's @reviewer is nobody, @robert is that agent.
      fleetRows = { ...fleetRows, "l-bot": { label: "robert", state: "online" } };
      act(() => notify?.());
      await waitFor(() => expect(result.current?.targets.map((target) => target.label)).toEqual(["robert", "analyst"]));
      const renamed = resolveCommentRecipients(result.current, "@bot @robert look");
      expect(renamed.recipients.map(({ target }) => target.linkId)).toEqual(["l-bot"]);
      expect(renamed.unreachable).toEqual([{ role: "mention", name: "bot", reason: "@bot isn't a live agent." }]);

      // Gone from the Fleet: no longer a live agent, so nothing goes to it.
      fleetRows = { "l-analyst": fleetRows["l-analyst"]! };
      act(() => notify?.());
      await waitFor(() => expect(result.current?.targets.find((target) => target.linkId === "l-bot")?.state)
        .not.toBe("online"));
      const removed = resolveCommentRecipients(result.current, "@analyst @robert look");
      expect(removed.recipients.map(({ target }) => target.linkId)).toEqual(["l-analyst"]);
      expect(removed.unreachable.map(({ name }) => name)).toEqual(["robert"]);
    });

    it("a roster agent's rename, replacement and removal reach rosterTargets without a remount", async () => {
      let rosterRows = [
        { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_bot", node: null, label: "bot", state: "online" as const },
      ];
      let notify: (() => void) | null = null;
      const nexus = provider("lens.nexus");
      Object.assign(nexus.entry.integration.commentDelivery!, {
        fileOwners: {
          getSnapshot: () => rosterRows,
          subscribe: (listener: () => void) => {
            notify = listener;
            return () => {
              notify = null;
            };
          },
          refresh: async () => undefined,
          send: vi.fn(async () => ({ status: "accepted" as const, messageId: "m_1" })),
        },
      });
      registry.integrations = [nexus.entry];

      const { result } = renderDelivery({ projectId: null });
      await waitFor(() => expect(result.current?.rosterTargets?.map((target) => target.direct?.agentId)).toEqual(["a_bot"]));

      // Another agent now answers to "reviewer": the next Send's @reviewer is that agent.
      rosterRows = [{ ...rosterRows[0]!, agentId: "a_bot_2" }];
      act(() => notify?.());
      await waitFor(() => expect(result.current?.rosterTargets?.map((target) => target.direct?.agentId)).toEqual(["a_bot_2"]));
      expect(resolveCommentRecipients(result.current, "@bot hi").recipients.map(({ target }) => target.direct?.agentId))
        .toEqual(["a_bot_2"]);

      // Renamed: @reviewer is nobody now.
      rosterRows = [{ ...rosterRows[0]!, label: "robert" }];
      act(() => notify?.());
      await waitFor(() => expect(result.current?.rosterTargets?.map((target) => target.label)).toEqual(["robert"]));
      expect(resolveCommentRecipients(result.current, "@bot hi").unreachable.map(({ name }) => name)).toEqual(["bot"]);

      // Gone.
      rosterRows = [];
      act(() => notify?.());
      await waitFor(() => expect(result.current?.rosterTargets ?? []).toEqual([]));
      expect(resolveCommentRecipients(result.current, "@robert hi").recipients).toEqual([]);
    });
  });
});
