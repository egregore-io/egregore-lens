// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  const runtime = {
    projects: {
      get: (id: string) => runtimeStub.get(id),
      getManager: (id: string) => runtimeStub.getManager(id),
      relinkRuntimeLink: (...args: unknown[]) => runtimeStub.relinkRuntimeLink(...args),
    },
  };
  return { useLensRuntimeOptional: () => (runtimeStub.present ? runtime : null) };
});

import { useProjectCommentDelivery } from "./commentDelivery";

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
    metadata: { label: id },
    provider_id: null,
    integration_id: null,
    ...overrides,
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

describe("Bug 3 & roster human support in useProjectCommentDelivery", () => {
  it("does not drop an unavailable project link from rosterTargets while live on Nexus, and includes human roster members", async () => {
    const coordinatorLink = link("triage", { target_id: "a_triage", role: "pm", metadata: { label: "triage" } });
    const analystLink = link("keeper", { target_id: "a_keeper", metadata: { label: "keeper" } });
    runtimeStub.get.mockResolvedValue({
      project: { id: "p1" },
      runtime_links: [coordinatorLink, analystLink],
    });
    const rosterSend = vi.fn(async () => ({ status: "accepted" as const, messageId: "m_ok" }));
    registry.integrations = [
      {
        extension: { id: "lens.nexus", name: "Nexus" },
        integration: {
          id: "nexus",
          fleetDeclaration: { kinds: ["nexus-agent"], label: "Nexus agent" },
          fleet: {
            // Simulate manager's Fleet row transiently unavailable while reviewer is online.
            getSnapshot: (links: readonly ProjectIntegrationRuntimeLink[]) =>
              links.map((item) => ({
                linkId: item.id,
                label: item.id,
                state: item.id === "triage" ? ("unavailable" as const) : ("online" as const),
              })),
            subscribe: () => () => undefined,
            refresh: async () => [],
          },
          commentDelivery: {
            send: vi.fn(async () => ({ status: "accepted" as const, messageId: "m_link" })),
            roster: {
              getSnapshot: () => [
                { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_triage", node: null, label: "triage", state: "online", memberKind: "agent" },
                { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_keeper", node: null, label: "keeper", state: "online", memberKind: "agent" },
                { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_host", node: null, label: "Host", state: "online", memberKind: "human" },
              ],
              subscribe: () => () => undefined,
              refresh: async () => undefined,
              send: rosterSend,
            },
          },
        },
      },
    ];

    const { result } = renderHook(() => useProjectCommentDelivery({ projectId: "p1" }));
    await waitFor(() => expect(result.current?.targets).toHaveLength(2));

    // reviewer is live in project targets -> deduplicated out of rosterTargets.
    // manager is unavailable in project targets -> kept live in rosterTargets instead of vanishing from both!
    // Operator (human) is preserved in rosterTargets with memberKind: "human".
    const rosterLabels = (result.current?.rosterTargets ?? []).map((t) => [t.label, t.memberKind]);
    expect(rosterLabels).toEqual([
      ["triage", "agent"],
      ["Host", "human"],
    ]);

    const operatorTarget = result.current!.rosterTargets!.find((t) => t.label === "Host")!;
    await expect(
      result.current!.send(operatorTarget, { text: "Ping @Host", key: "lens-comment:host-1" }),
    ).resolves.toEqual({ status: "accepted", providerId: "lens.nexus", messageId: "m_ok" });
    expect(rosterSend).toHaveBeenCalledTimes(1);
  });

  it("never binds a human Nexus roster member as an implicit agent owner on Operator-assigned tickets", async () => {
    const analystLink = link("keeper", { target_id: "a_keeper", metadata: { label: "keeper" } });
    runtimeStub.get.mockResolvedValue({
      project: { id: "p1" },
      runtime_links: [analystLink],
    });
    registry.integrations = [
      {
        extension: { id: "lens.nexus", name: "Nexus" },
        integration: {
          id: "nexus",
          fleetDeclaration: { kinds: ["nexus-agent"], label: "Nexus agent" },
          fleet: {
            getSnapshot: (links: readonly ProjectIntegrationRuntimeLink[]) =>
              links.map((item) => ({ linkId: item.id, label: item.id, state: "online" as const })),
            subscribe: () => () => undefined,
            refresh: async () => [],
          },
          commentDelivery: {
            send: vi.fn(async () => ({ status: "accepted" as const, messageId: "m_link" })),
            roster: {
              getSnapshot: () => [
                { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_keeper", node: null, label: "keeper", state: "online", memberKind: "agent" },
                { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_host", node: null, label: "Host", state: "online", memberKind: "human" },
              ],
              subscribe: () => () => undefined,
              refresh: async () => undefined,
              send: vi.fn(async () => ({ status: "accepted" as const, messageId: "m_human" })),
            },
          },
        },
      },
    ];

    const { result } = renderHook(() =>
      useProjectCommentDelivery({ projectId: "p1", assigneeId: "host" }),
    );
    await waitFor(() => expect(result.current?.rosterTargets).toHaveLength(1));

    // Operator stays selectable/mentionable in rosterTargets, but NEVER auto-bound as ownerLinkId.
    expect(result.current!.ownerLinkId).toBeNull();
    expect(result.current!.rosterTargets!.map((t) => [t.label, t.memberKind])).toEqual([["Host", "human"]]);
  });
});
