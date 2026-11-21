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
  runtimeStub: { get: vi.fn() },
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
    projects: { get: (id: string) => runtimeStub.get(id) },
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

import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import {
  useProjectLinkedFleet,
  useProjectLinkedFleetForProject,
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
        title: "Agents and threads",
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
