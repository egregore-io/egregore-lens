// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ProjectFleetLinkRow,
  ProjectFleetSource,
  ProjectIntegrationRuntimeLink,
} from "@/ports";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";

const { registry, mockTo, runtimeStub } = vi.hoisted(() => ({
  registry: { integrations: [] as unknown[], revision: 0, listeners: new Set<() => void>() },
  mockTo: vi.fn(),
  runtimeStub: { getManager: vi.fn(), get: vi.fn() },
}));

vi.mock("@/ui/extensions/host", () => ({
  listRegisteredProjectIntegrations: () => registry.integrations,
  registeredExtensionsRevision: () => registry.revision,
  subscribeRegisteredExtensions: (listener: () => void) => {
    registry.listeners.add(listener);
    return () => registry.listeners.delete(listener);
  },
  useNavigation: () => ({ to: mockTo }),
}));

vi.mock("@/runtime", () => {
  const runtime = {
    projects: { getManager: runtimeStub.getManager, get: (id: string) => runtimeStub.get(id) },
    // Like production: no dedicated "projects_changed" channel ever fires.
    // Project changes reach the app only as LENS_PROJECTS_REFRESH_EVENT from
    // the global AG-UI consumer (see src/runtime/agui/projectsChangedDelivery.test.tsx).
    events: { subscribe: async () => () => undefined },
  };
  return { useLensRuntime: () => runtime };
});

function projectsChanged(detail: Record<string, unknown>) {
  window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail }));
}

import * as homeFleet from "./ProjectsHomeFleet";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import {
  useProjectLinkedFleet,
  useProjectLinkedFleetForProject,
  useProjectRuntimeLinkState,
} from "./useProjectLinkedFleet";

function link(id: string, overrides: Partial<ProjectRuntimeLink> = {}): ProjectRuntimeLink {
  return {
    id,
    project_id: "p1",
    kind: "provider-agent",
    source: "locator",
    target_id: `a_${id}`,
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: { label: `stored-${id}` },
    provider_id: null,
    integration_id: null,
    ...overrides,
  };
}

type FakeSource = ProjectFleetSource & {
  notify(): void;
  rows: (links: readonly ProjectIntegrationRuntimeLink[]) => readonly ProjectFleetLinkRow[] | null;
  getSnapshot: ReturnType<typeof vi.fn>;
  refresh: ReturnType<typeof vi.fn>;
  subscribers: Set<() => void>;
};

function fakeSource(
  rows: FakeSource["rows"] = (links) =>
    links.map((item) => ({ linkId: item.id, label: `live-${item.id}`, state: "online" })),
): FakeSource {
  const subscribers = new Set<() => void>();
  const source = {
    rows,
    subscribers,
    getSnapshot: vi.fn((links: readonly ProjectIntegrationRuntimeLink[]) => source.rows(links)),
    subscribe: (listener: () => void) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    refresh: vi.fn(async (links: readonly ProjectIntegrationRuntimeLink[]) => source.rows(links)),
    notify: () => subscribers.forEach((listener) => listener()),
  } as FakeSource;
  return source;
}

function register(source: ProjectFleetSource | undefined, open = vi.fn()) {
  registry.integrations = [
    {
      extension: { id: "lens.nexus", name: "Provider" },
      integration: {
        id: "nexus",
        contract: "lens.project-nexus",
        version: 1,
        title: "Agents and channels",
        goToLabel: "Go",
        fleetDeclaration: { kinds: ["provider-agent"], label: "Linked agent" },
        ...(source ? { fleet: source } : {}),
        Render: () => null,
        open: (input: unknown) => {
          open(input);
          return { extensionId: "lens.nexus", surfaceId: "conversation", params: { link: "x" } };
        },
      },
    },
  ];
  return open;
}

beforeEach(() => {
  registry.integrations = [];
  registry.revision = 0;
  mockTo.mockReset();
  runtimeStub.get.mockReset();
});
afterEach(cleanup);

describe("useProjectLinkedFleet", () => {
  it("lists linked agents from the provider and re-reads them when it notifies", async () => {
    const source = fakeSource();
    register(source);
    const links = [link("l1")];
    const { result } = renderHook(() => useProjectLinkedFleet({ projectId: "p1", links }));
    await waitFor(() => expect(source.refresh).toHaveBeenCalledWith(links));
    expect(result.current.members.map((member) => [member.label, member.state])).toEqual([
      ["live-l1", "online"],
    ]);

    source.rows = (items) => items.map((item) => ({ linkId: item.id, label: "renamed", state: "offline" }));
    act(() => source.notify());
    expect(result.current.members.map((member) => [member.label, member.state])).toEqual([
      ["renamed", "offline"],
    ]);
  });

  it.each<[string, () => FakeSource | undefined]>([
    ["has no source", () => undefined],
    ["is not ready", () => fakeSource(() => null)],
    [
      "throws",
      () =>
        fakeSource((): readonly ProjectFleetLinkRow[] => {
          throw new Error("boom");
        }),
    ],
  ])("lists stored labels as unavailable when the provider %s", async (_label, make) => {
    register(make());
    const { result } = renderHook(() =>
      useProjectLinkedFleet({ projectId: "p1", links: [link("l1")] }),
    );
    await act(async () => {});
    expect(result.current.members).toMatchObject([
      { label: "stored-l1", state: "unavailable", statusLabel: "Provider unavailable", live: false },
    ]);
  });

  it("falls back when the provider's refresh fails", async () => {
    const source = fakeSource();
    source.refresh.mockRejectedValueOnce(new Error("gateway down"));
    register(source);
    const { result } = renderHook(() =>
      useProjectLinkedFleet({ projectId: "p1", links: [link("l1")] }),
    );
    await waitFor(() =>
      expect(result.current.members).toMatchObject([
        { label: "stored-l1", statusLabel: "Provider unavailable", live: false },
      ]),
    );
  });

  it("retires a source switch and a late refresh from the previous project", async () => {
    const pending: Array<() => void> = [];
    const source = fakeSource();
    source.refresh.mockImplementation(
      (links: readonly ProjectIntegrationRuntimeLink[]) =>
        new Promise((resolve) => pending.push(() => resolve(source.rows(links)))),
    );
    register(source);
    const p1 = [link("l1")];
    const p2 = [link("l2", { project_id: "p2" })];
    const { result, rerender } = renderHook(
      ({ projectId, links }) => useProjectLinkedFleet({ projectId, links }),
      { initialProps: { projectId: "p1", links: p1 } },
    );
    await waitFor(() => expect(pending).toHaveLength(1));
    const p1Listener = [...source.subscribers][0];

    rerender({ projectId: "p2", links: p2 });
    await waitFor(() => expect(pending).toHaveLength(2));
    expect(source.subscribers.has(p1Listener!)).toBe(false);
    source.getSnapshot.mockClear();

    await act(async () => pending[0]!());
    expect(result.current.members.map((member) => member.linkId)).toEqual(["l2"]);
    expect(
      source.getSnapshot.mock.calls.every(([links]) =>
        (links as ProjectRuntimeLink[]).every((item) => item.project_id === "p2"),
      ),
    ).toBe(true);
  });

  it("opens with the provider's title, and with no title when the provider gives none", async () => {
    const source = fakeSource();
    const open = vi.fn();
    register(source, open);
    const entry = registry.integrations[0] as { integration: { open: (input: unknown) => unknown } };
    let title: string | undefined = "trisha";
    entry.integration.open = (input: unknown) => {
      open(input);
      return { extensionId: "lens.nexus", surfaceId: "conversation", params: { link: "x" }, ...(title ? { title } : {}) };
    };
    const links = [link("l1")];
    const { result } = renderHook(() => useProjectLinkedFleet({ projectId: "p1", links }));
    await act(async () => {});
    act(() => result.current.open(result.current.members[0]!));
    expect(mockTo).toHaveBeenLastCalledWith(expect.objectContaining({ title: "trisha" }));

    title = undefined;
    act(() => result.current.open(result.current.members[0]!));
    expect(mockTo.mock.calls.at(-1)?.[0]).not.toHaveProperty("title");
  });

  it("opens a provider row through the integration seat with its link id, and never an unresolved one", async () => {
    const source = fakeSource();
    const open = register(source);
    const links = [
      link("l1"),
      link("legacy", { source: null }),
      link("thread", { kind: "provider-thread" }),
      link("elsewhere", { project_id: "p2" }),
    ];
    const { result } = renderHook(() => useProjectLinkedFleet({ projectId: "p1", links }));
    await act(async () => {});
    const live = result.current.members.find((member) => member.linkId === "l1")!;
    const legacy = result.current.members.find((member) => member.linkId === "legacy")!;
    expect(result.current.members.map((member) => member.linkId).sort()).toEqual(["l1", "legacy"]);

    act(() => result.current.open(live));
    expect(open).toHaveBeenCalledWith({
      projectId: "p1",
      selectedId: "l1",
      runtimeLinks: links.filter((item) => item.project_id === "p1"),
    });
    expect(mockTo).toHaveBeenCalledWith({
      kind: "extension-surface",
      extensionId: "lens.nexus",
      extensionSurfaceId: "conversation",
      params: { link: "x" },
    });

    open.mockClear();
    mockTo.mockClear();
    act(() => result.current.open(legacy));
    expect(open).not.toHaveBeenCalled();
    expect(mockTo).not.toHaveBeenCalled();
  });

  it("navigates nowhere when the host refuses the open (null)", async () => {
    const source = fakeSource();
    const open = register(source);
    const entry = registry.integrations[0] as { integration: { open: (input: unknown) => unknown } };
    entry.integration.open = (input: unknown) => {
      open(input);
      return null;
    };
    const { result } = renderHook(() => useProjectLinkedFleet({ projectId: "p1", links: [link("l1")] }));
    await act(async () => {});

    act(() => result.current.open(result.current.members[0]!));

    expect(open).toHaveBeenCalledOnce();
    expect(mockTo).not.toHaveBeenCalled();
  });

  it.each(["opened", "refocused"] as const)(
    "navigates nowhere when the host acknowledges a side open (%s)",
    async (status) => {
      const source = fakeSource();
      const open = register(source);
      const entry = registry.integrations[0] as { integration: { open: (input: unknown) => unknown } };
      entry.integration.open = (input: unknown) => {
        open(input);
        return { status, surfaceId: "extension:lens.nexus:nexus-side-chat:right:chat-x" };
      };
      const { result } = renderHook(() => useProjectLinkedFleet({ projectId: "p1", links: [link("l1")] }));
      await act(async () => {});

      act(() => result.current.open(result.current.members[0]!));

      expect(open).toHaveBeenCalledOnce();
      expect(mockTo).not.toHaveBeenCalled();
    },
  );
});

describe("useProjectLinkedFleet: provider isolation and current link values", () => {
  function registerTwo(nexus: unknown, board: unknown) {
    registry.integrations = [
      ...(register(nexus as ProjectFleetSource), registry.integrations),
      {
        extension: { id: "lens.action-board", name: "Board" },
        integration: {
          id: "action-board",
          contract: "lens.project-action-board",
          version: 1,
          title: "Action Board",
          goToLabel: "Go",
          fleetDeclaration: { kinds: ["board-agent"], label: "Board agent" },
          fleet: board,
          Render: () => null,
          open: () => ({ extensionId: "lens.action-board", surfaceId: "board", params: {} }),
        },
      },
    ];
  }
  const throwing = (where: "subscribe" | "refresh") => ({
    getSnapshot: () => [],
    subscribe: () => {
      if (where === "subscribe") throw new Error("provider subscribe broke");
      return () => undefined;
    },
    refresh: (() => {
      if (where === "refresh") throw new Error("provider refresh broke");
      return Promise.resolve([]);
    }) as ProjectFleetSource["refresh"],
  });

  it.each(["subscribe", "refresh"] as const)(
    "isolates a provider whose %s throws synchronously and keeps its links as unavailable",
    async (where) => {
      register(throwing(where));
      let result: ReturnType<typeof renderHook<ReturnType<typeof useProjectLinkedFleet>, unknown>>["result"] | undefined;
      expect(() => {
        result = renderHook(() => useProjectLinkedFleet({ projectId: "p1", links: [link("l1")] })).result;
      }).not.toThrow();
      await act(async () => {});
      expect(result!.current.members).toMatchObject([
        { label: "stored-l1", state: "unavailable", statusLabel: "Provider unavailable", live: false },
      ]);
    },
  );

  it("survives a provider whose unsubscribe throws on cleanup", async () => {
    register({ ...fakeSource(), subscribe: () => () => { throw new Error("cleanup broke"); } });
    const view = renderHook(({ id }) => useProjectLinkedFleet({ projectId: id, links: [link("l1", { project_id: id })] }), {
      initialProps: { id: "p1" },
    });
    await act(async () => {});
    expect(() => view.rerender({ id: "p2" })).not.toThrow();
    expect(() => view.unmount()).not.toThrow();
  });

  it("keeps the other provider's rows live when one provider throws", async () => {
    const live = fakeSource((links) =>
      links.map((item) => ({ linkId: item.id, label: `live-${item.id}`, state: "online" as const })),
    );
    registerTwo(throwing("subscribe"), live);
    const { result } = renderHook(() =>
      useProjectLinkedFleet({ projectId: "p1", links: [link("l1"), link("b1", { kind: "board-agent" })] }),
    );
    await act(async () => {});
    expect(result.current.members.map((member) => [member.linkId, member.label, member.live])).toEqual([
      ["b1", "live-b1", true],
      ["l1", "stored-l1", false],
    ]);
  });

  it("feeds the current link values to the provider and the fallback without resubscribing", async () => {
    const source = fakeSource((links) =>
      links.map((item) => ({ linkId: item.id, label: String(item.metadata.label), state: "offline" as const })),
    );
    const subscribe = vi.spyOn(source, "subscribe");
    register(source);
    const view = renderHook(({ links }) => useProjectLinkedFleet({ projectId: "p1", links }), {
      initialProps: { links: [link("l1", { metadata: { label: "old" } })] },
    });
    await act(async () => {});
    expect(view.result.current.members[0]?.label).toBe("old");

    view.rerender({ links: [link("l1", { metadata: { label: "new" } })] });
    expect(view.result.current.members[0]?.label).toBe("new");
    expect(source.getSnapshot.mock.calls.at(-1)?.[0]?.[0]?.metadata).toEqual({ label: "new" });
    expect(subscribe).toHaveBeenCalledTimes(1);

    // The stored-label fallback uses the current value too.
    source.rows = () => null;
    act(() => source.notify());
    expect(view.result.current.members[0]).toMatchObject({ label: "new", live: false });
    view.rerender({ links: [link("l1", { metadata: { label: "newer" } })] });
    expect(view.result.current.members[0]).toMatchObject({ label: "newer", live: false });
    expect(subscribe).toHaveBeenCalledTimes(1);
  });
});

describe("useProjectLinkedFleetForProject", () => {
  function detail(projectId: string, links: ProjectRuntimeLink[]) {
    return { project: { id: projectId }, runtime_links: links, sessions: [], resources: [] };
  }

  it("shows a newly saved link after a project refresh event without a reload", async () => {
    register(fakeSource());
    runtimeStub.get.mockResolvedValueOnce(detail("p1", [])).mockResolvedValue(detail("p1", [link("l1")]));
    const { result } = renderHook(() => useProjectLinkedFleetForProject("p1"));
    await waitFor(() => expect(runtimeStub.get).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(result.current.members).toEqual([]);

    await act(async () => projectsChanged({ id: "p1", runtime_link_added: "l1" }));
    await waitFor(() =>
      expect(result.current.members.map((member) => member.label)).toEqual(["live-l1"]),
    );
  });

  it("ignores another project's refresh event but honours one without a project id", async () => {
    register(fakeSource());
    runtimeStub.get.mockResolvedValue(detail("p1", []));
    renderHook(() => useProjectLinkedFleetForProject("p1"));
    await waitFor(() => expect(runtimeStub.get).toHaveBeenCalledTimes(1));
    await act(async () => projectsChanged({ id: "p2", runtime_link_added: "x" }));
    expect(runtimeStub.get).toHaveBeenCalledTimes(1);
    await act(async () => projectsChanged({}));
    await waitFor(() => expect(runtimeStub.get).toHaveBeenCalledTimes(2));
  });

  it("applies nothing from a late read for the previous project", async () => {
    register(fakeSource());
    let releaseP1: () => void = () => undefined;
    runtimeStub.get.mockImplementation((id: string) =>
      id === "p1"
        ? new Promise((resolve) => {
            releaseP1 = () => resolve(detail("p1", [link("l1")]));
          })
        : Promise.resolve(detail("p2", [link("l2", { project_id: "p2" })])),
    );
    const { result, rerender } = renderHook(({ id }) => useProjectLinkedFleetForProject(id), {
      initialProps: { id: "p1" },
    });
    await waitFor(() => expect(runtimeStub.get).toHaveBeenCalledWith("p1"));
    rerender({ id: "p2" });
    await waitFor(() =>
      expect(result.current.members.map((member) => member.linkId)).toEqual(["l2"]),
    );
    await act(async () => releaseP1());
    expect(result.current.members.map((member) => member.linkId)).toEqual(["l2"]);
  });
});

it("marks retained project links stale after a failed refresh, until a read succeeds again", async () => {
  const row = link("l1");
  const record = { project: { id: "p1" }, runtime_links: [row] };
  runtimeStub.get.mockResolvedValueOnce(record).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(record);
  const { result } = renderHook(() => useProjectRuntimeLinkState("p1"));
  await waitFor(() => expect(result.current.loaded).toBe(true));
  act(() => projectsChanged({ id: "p1" }));
  await waitFor(() => expect(result.current.loaded).toBe(false));
  expect(result.current.links).toEqual([row]);
  act(() => projectsChanged({ id: "p1" }));
  await waitFor(() => expect(result.current.loaded).toBe(true));
});

it("retires a published PM callback immediately on reassignment, even when the same links are read again", async () => {
  const first = link("first");
  const next = link("next");
  const links = [first, next];
  const detail = { project: { id: "p1" }, runtime_links: links };
  const designation = (row: ProjectRuntimeLink) => ({
    project_id: "p1", status: "set", link: { link_row_id: row.id, kind: row.kind, source: row.source, target_id: row.target_id },
  });
  const open = register(fakeSource());
  runtimeStub.getManager.mockResolvedValueOnce(designation(first)).mockResolvedValue(designation(next));
  let finish!: (value: typeof detail) => void;
  runtimeStub.get.mockResolvedValueOnce(detail).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const hook = renderHook(() => homeFleet.useProjectsHomeFleet("p1"));
  await waitFor(() => expect(hook.result.current.manager?.linkId).toBe(first.id));
  const published = hook.result.current;
  act(() => {
    projectsChanged({ id: "p1", project_manager: { change: "set", revision: 2 } });
    published.open(published.manager!);
  });
  expect(open).not.toHaveBeenCalled();
  expect(hook.result.current.manager).toBeNull();
  await act(async () => finish(detail));
  await waitFor(() => expect(hook.result.current.manager?.linkId).toBe(next.id));
  published.open(published.manager!);
  expect(open).not.toHaveBeenCalled();
  hook.result.current.open(hook.result.current.manager!);
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ selectedId: next.id }));
});

it("failed link removal read leaves no actionable Fleet members until an authoritative retry", async () => {
  const first = link("removed");
  const live = link("retained");
  const detail = (links: ProjectRuntimeLink[]) => ({ project: { id: "p1" }, runtime_links: links });
  const open = register(fakeSource());
  runtimeStub.getManager.mockResolvedValue({ project_id: "p1", status: "unset" });
  runtimeStub.get.mockResolvedValueOnce(detail([first, live])).mockRejectedValueOnce(new Error("read failed")).mockResolvedValueOnce(detail([live]));
  const hook = renderHook(() => homeFleet.useProjectsHomeFleet("p1"));
  await waitFor(() => expect(hook.result.current.members.map(member => member.linkId)).toContain(first.id));
  const published = hook.result.current;
  const removed = published.members.find(member => member.linkId === first.id)!;
  act(() => projectsChanged({ id: "p1", runtime_link_removed: first.id }));
  await waitFor(() => expect(hook.result.current.working).toBeNull());
  published.open(removed);
  expect(open).not.toHaveBeenCalled();
  expect(hook.result.current.links).toHaveLength(0);
  expect(hook.result.current.members).toHaveLength(0);
  act(() => projectsChanged({ id: "p1" }));
  await waitFor(() => expect(hook.result.current.members.map(member => member.linkId)).toEqual([live.id]));
  hook.result.current.open(removed);
  published.open(removed);
  expect(open).not.toHaveBeenCalled();
  hook.result.current.open(hook.result.current.members[0]!);
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ selectedId: live.id }));
});
