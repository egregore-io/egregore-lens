// @vitest-environment jsdom
// Mounted regression for rail writer settlement (real useProjectRuntimeLinkState,
// real useProjectRailAgentsChannels, real useProjectRuntimeLinkActions):
// - A successful link or unlink while the rail stays open settles as `committed`
//   even when its own post-write IPC read-back remains pending (data freshness
//   invalidation must not make the writer treat an open rail as closed).
// - Genuine collapse (unmount) or project switch retires the captured writer
//   with zero storage writes if not yet sent, or `retired(committed: true)` if
//   the view closed while storage was already in flight.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectIntegrationRenderProps,
  ProjectRuntimeLinkActions,
} from "@/ports";
import type { ProjectRuntimeLink, ProjectRuntimeLinkReceipt } from "@/runtime/types/projects";

const { registry, runtimeStub, seenWriters } = vi.hoisted(() => ({
  registry: { integrations: [] as unknown[], revision: 0, listeners: new Set<() => void>() },
  runtimeStub: {
    get: vi.fn(),
    getManager: vi.fn(),
    addScopedRuntimeLink: vi.fn(),
    removeScopedRuntimeLink: vi.fn(),
  },
  seenWriters: [] as Array<ProjectRuntimeLinkActions | undefined>,
}));

vi.mock("@/ui/extensions/host", () => ({
  listRegisteredProjectIntegrations: () => registry.integrations,
  registeredExtensionsRevision: () => registry.revision,
  registeredExtensionIsDisabled: () => false,
  subscribeRegisteredExtensions: (listener: () => void) => {
    registry.listeners.add(listener);
    return () => registry.listeners.delete(listener);
  },
  useNavigation: () => ({ to: vi.fn() }),
}));

vi.mock("@/runtime", () => {
  const runtime = {
    projects: {
      get: (id: string) => runtimeStub.get(id),
      getManager: (id: string) => runtimeStub.getManager(id),
      addScopedRuntimeLink: (...args: unknown[]) => runtimeStub.addScopedRuntimeLink(...args),
      removeScopedRuntimeLink: (...args: unknown[]) => runtimeStub.removeScopedRuntimeLink(...args),
    },
    events: { subscribe: async () => () => undefined },
  };
  return { useLensRuntime: () => runtime, useLensRuntimeOptional: () => null, lensRuntimeVisit: () => 1 };
});

vi.mock("./ProjectManagerControl", () => ({
  ProjectManagerControl: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

import { useProjectRuntimeLinkState } from "./useProjectLinkedFleet";
import { useProjectRailAgentsChannels } from "./ProjectRailAgentsChannels";

const existingLink: ProjectRuntimeLink = {
  id: "link-existing",
  project_id: "p1",
  kind: "nexus-thread",
  source: "http://127.0.0.1:4100",
  target_id: "general",
  role: "member",
  created_at: 1,
  updated_at: 1,
  provider_id: "lens.nexus",
  integration_id: "nexus",
  metadata: { label: "general" },
};

const addReceipt: ProjectRuntimeLinkReceipt = {
  id: "link-ops",
  kind: "nexus-thread",
  source: "http://127.0.0.1:4100",
  targetId: "ops",
  role: "member",
  createdAt: 2,
  updatedAt: 2,
};

const removeReceipt: ProjectRuntimeLinkReceipt = {
  id: "link-existing",
  kind: "nexus-thread",
  source: "http://127.0.0.1:4100",
  targetId: "general",
  role: "member",
  createdAt: 1,
  updatedAt: 3,
};

function FakeNexusRailView(props: ProjectIntegrationRenderProps) {
  seenWriters.push(props.runtimeLinkActions);
  return <div data-testid="fake-nexus-rail">{props.projectId}</div>;
}

function MountedHomeRail({ projectId }: { projectId: string }) {
  const { links, refresh, isCurrent } = useProjectRuntimeLinkState(projectId);
  const fleet = useProjectRailAgentsChannels({
    projectId,
    links,
    refreshLinks: refresh,
    isCurrent,
    home: { visibleLinkIds: links.map((l) => l.id), managerLinkId: null },
  });
  return <>{fleet.body}</>;
}

describe("ProjectRailAgentsChannels real writer settlement", () => {
  beforeEach(() => {
    seenWriters.length = 0;
    runtimeStub.get.mockReset();
    runtimeStub.getManager.mockReset();
    runtimeStub.addScopedRuntimeLink.mockReset();
    runtimeStub.removeScopedRuntimeLink.mockReset();
    registry.integrations = [
      {
        extension: { id: "lens.nexus", source: "bundled", status: "active" },
        integration: {
          id: "nexus",
          title: "Agents and channels",
          contract: "lens.project-nexus",
          version: 1,
          runtimeLinkWrite: { kinds: ["nexus-agent", "nexus-thread"] },
          open: vi.fn(),
          Render: FakeNexusRailView,
        },
      },
    ];
    registry.revision += 1;
  });

  afterEach(() => {
    cleanup();
  });

  it("settles add and remove as committed when the rail stays open and its post-write read-back is still pending", async () => {
    // 1st read resolves initial links; 2nd and 3rd reads (post-write read-backs) remain pending.
    runtimeStub.get
      .mockResolvedValueOnce({ project: { id: "p1" }, runtime_links: [existingLink] })
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockImplementationOnce(() => new Promise(() => undefined));
    runtimeStub.addScopedRuntimeLink.mockResolvedValueOnce(addReceipt);
    runtimeStub.removeScopedRuntimeLink.mockResolvedValueOnce(removeReceipt);

    render(<MountedHomeRail projectId="p1" />);
    await waitFor(() => {
      expect(runtimeStub.get).toHaveBeenCalledTimes(1);
      expect(seenWriters.at(-1)).toBeDefined();
    });

    const writer = seenWriters.at(-1)!;
    const addResult = await act(async () =>
      writer.add({
        kind: "nexus-thread",
        source: "http://127.0.0.1:4100",
        targetId: "ops",
        metadata: { label: "ops" },
      }),
    );
    expect(runtimeStub.addScopedRuntimeLink).toHaveBeenCalledTimes(1);
    expect(runtimeStub.get).toHaveBeenCalledTimes(2);
    expect(addResult).toEqual({
      status: "committed",
      receipt: addReceipt,
    });

    const removeResult = await act(async () =>
      writer.remove({ id: existingLink.id }),
    );
    expect(runtimeStub.removeScopedRuntimeLink).toHaveBeenCalledTimes(1);
    expect(runtimeStub.get).toHaveBeenCalledTimes(3);
    expect(removeResult).toEqual({
      status: "committed",
      receipt: removeReceipt,
    });
  });

  it("retires the captured writer on collapse/unmount with zero storage calls", async () => {
    runtimeStub.get.mockResolvedValueOnce({ project: { id: "p1" }, runtime_links: [existingLink] });

    const { unmount } = render(<MountedHomeRail projectId="p1" />);
    await waitFor(() => {
      expect(seenWriters.at(-1)).toBeDefined();
    });
    const writer = seenWriters.at(-1)!;

    unmount();

    const result = await writer.add({
      kind: "nexus-thread",
      source: "http://127.0.0.1:4100",
      targetId: "after-collapse",
    });
    expect(runtimeStub.addScopedRuntimeLink).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "refused",
      code: "retired",
      committed: false,
    });
  });

  it("retires the captured writer on project switch with zero storage calls", async () => {
    runtimeStub.get
      .mockResolvedValueOnce({ project: { id: "p1" }, runtime_links: [existingLink] })
      .mockResolvedValueOnce({ project: { id: "p2" }, runtime_links: [] });

    const { rerender } = render(<MountedHomeRail projectId="p1" />);
    await waitFor(() => {
      expect(seenWriters.at(-1)).toBeDefined();
    });
    const p1Writer = seenWriters.at(-1)!;

    rerender(<MountedHomeRail projectId="p2" />);

    const result = await p1Writer.add({
      kind: "nexus-thread",
      source: "http://127.0.0.1:4100",
      targetId: "after-switch",
    });
    expect(runtimeStub.addScopedRuntimeLink).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "refused",
      code: "retired",
      committed: false,
    });
  });

  it("reports retired(committed: true) when the rail collapses while the storage write is already in flight", async () => {
    runtimeStub.get.mockResolvedValueOnce({ project: { id: "p1" }, runtime_links: [existingLink] });
    let resolveStorage!: (receipt: ProjectRuntimeLinkReceipt) => void;
    runtimeStub.addScopedRuntimeLink.mockImplementationOnce(
      () =>
        new Promise<ProjectRuntimeLinkReceipt>((resolve) => {
          resolveStorage = resolve;
        }),
    );

    const { unmount } = render(<MountedHomeRail projectId="p1" />);
    await waitFor(() => {
      expect(seenWriters.at(-1)).toBeDefined();
    });
    const writer = seenWriters.at(-1)!;

    const pendingWrite = writer.add({
      kind: "nexus-thread",
      source: "http://127.0.0.1:4100",
      targetId: "ops",
    });
    unmount();
    resolveStorage(addReceipt);

    const result = await pendingWrite;
    expect(runtimeStub.addScopedRuntimeLink).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: "refused",
      code: "retired",
      committed: true,
    });
  });
});
