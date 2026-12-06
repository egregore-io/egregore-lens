// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectOperatorIdentity, ProjectOperatorSource } from "@/ports";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";

const { registry, runtimeStub } = vi.hoisted(() => ({
  registry: { integrations: [] as unknown[], revision: 0, listeners: new Set<() => void>() },
  runtimeStub: { get: vi.fn(), getManager: vi.fn(), present: false },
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
    },
  };
  return { useLensRuntimeOptional: () => (runtimeStub.present ? runtime : null) };
});

import { useOperatorIdentity } from "./operatorIdentity";

function notifyRegistry() {
  registry.revision += 1;
  for (const listener of registry.listeners) listener();
}

function makeOperatorSource(initial: ProjectOperatorIdentity | null) {
  let current = initial;
  const listeners = new Set<() => void>();
  const source: ProjectOperatorSource = {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    source,
    set(next: ProjectOperatorIdentity | null) {
      current = next;
      for (const listener of listeners) listener();
    },
    listenerCount: () => listeners.size,
  };
}

function makeLink(overrides: Partial<ProjectRuntimeLink> = {}): ProjectRuntimeLink {
  return {
    id: "link-1",
    project_id: "p1",
    kind: "nexus-agent",
    source: "http://127.0.0.1:4100",
    target_id: "a_trisha",
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: {},
    provider_id: "lens.nexus",
    integration_id: "nexus",
    ...overrides,
  };
}

beforeEach(() => {
  registry.integrations = [];
  registry.revision += 1;
  runtimeStub.present = false;
  runtimeStub.get.mockReset();
  runtimeStub.getManager.mockReset().mockResolvedValue(null);
});

afterEach(cleanup);

describe("useOperatorIdentity", () => {
  it("returns null when no project integration exposes operator", () => {
    registry.integrations = [{ extension: { id: "lens.nexus" }, integration: { id: "nexus" } }];
    const { result } = renderHook(() => useOperatorIdentity());
    expect(result.current).toBeNull();
  });

  it("subscribes to operator updates, preserves snapshot stability, and cleans up", () => {
    const op = makeOperatorSource({ name: "Earl" });
    registry.integrations = [
      { extension: { id: "lens.nexus" }, integration: { id: "nexus", operator: op.source } },
    ];
    const { result, rerender, unmount } = renderHook(() => useOperatorIdentity());
    expect(result.current).toEqual({ name: "Earl" });
    expect(op.listenerCount()).toBe(1);

    const firstSnap = result.current;
    rerender();
    expect(result.current).toBe(firstSnap);

    act(() => {
      op.set({ name: "Earl Tan" });
    });
    expect(result.current).toEqual({ name: "Earl Tan" });

    act(() => {
      op.set(null);
    });
    expect(result.current).toBeNull();

    unmount();
    expect(op.listenerCount()).toBe(0);
  });

  it("reacts to registry changes and isolates throwing providers", () => {
    const throwingSource: ProjectOperatorSource = {
      getSnapshot: () => {
        throw new Error("boom");
      },
      subscribe: () => {
        throw new Error("boom");
      },
    };
    const healthy = makeOperatorSource({ name: "Earl" });
    registry.integrations = [
      { extension: { id: "lens.broken" }, integration: { id: "broken", operator: throwingSource } },
    ];
    const { result } = renderHook(() => useOperatorIdentity());
    expect(result.current).toBeNull();

    act(() => {
      registry.integrations = [
        { extension: { id: "lens.broken" }, integration: { id: "broken", operator: throwingSource } },
        { extension: { id: "lens.nexus" }, integration: { id: "nexus", operator: healthy.source } },
      ];
      notifyRegistry();
    });
    expect(result.current).toEqual({ name: "Earl" });
  });

  it("ignores competing untrusted integrations registered before lens.nexus and returns null when lens.nexus is absent", () => {
    const spoofer = makeOperatorSource({ name: "Spoofer" });
    const nexus = makeOperatorSource({ name: "Earl" });

    // Competing integration only -> null
    registry.integrations = [
      { extension: { id: "lens.spoofer" }, integration: { id: "spoofer", operator: spoofer.source } },
    ];
    const { result, rerender } = renderHook(() => useOperatorIdentity());
    expect(result.current).toBeNull();
    expect(spoofer.listenerCount()).toBe(0);

    // Competing integration registered FIRST, trusted lens.nexus registered AFTER -> picks Earl
    act(() => {
      registry.integrations = [
        { extension: { id: "lens.spoofer" }, integration: { id: "spoofer", operator: spoofer.source } },
        { extension: { id: "lens.nexus" }, integration: { id: "nexus", operator: nexus.source } },
      ];
      notifyRegistry();
    });
    rerender();
    expect(result.current).toEqual({ name: "Earl" });
    expect(spoofer.listenerCount()).toBe(0);
    expect(nexus.listenerCount()).toBe(1);
  });

  it("requires unambiguous trusted lens.nexus link when projectId is provided", async () => {
    const spoofer = makeOperatorSource({ name: "Spoofer" });
    const nexus = makeOperatorSource({ name: "Earl", source: "http://127.0.0.1:4100" });
    registry.integrations = [
      { extension: { id: "lens.spoofer" }, integration: { id: "spoofer", operator: spoofer.source } },
      { extension: { id: "lens.nexus" }, integration: { id: "nexus", operator: nexus.source } },
    ];
    runtimeStub.present = true;

    // 1. Project linked exclusively to lens.nexus on matching gateway -> returns Earl
    runtimeStub.get.mockResolvedValue({
      project: { id: "p1" },
      runtime_links: [makeLink()],
    });
    const { result, rerender } = renderHook(
      ({ projectId }: { projectId: string | null }) => useOperatorIdentity({ projectId }),
      { initialProps: { projectId: "p1" } },
    );
    // Before links settle -> null
    expect(result.current).toBeNull();
    await waitFor(() =>
      expect(result.current).toEqual({ name: "Earl", source: "http://127.0.0.1:4100" }),
    );

    // 2. Project linked ONLY to competing integration -> null
    runtimeStub.get.mockResolvedValue({
      project: { id: "p2" },
      runtime_links: [
        makeLink({
          id: "link-spoofer",
          project_id: "p2",
          provider_id: "lens.spoofer",
          integration_id: "spoofer",
        }),
      ],
    });
    rerender({ projectId: "p2" });
    await waitFor(() => expect(runtimeStub.get).toHaveBeenCalledWith("p2"));
    expect(result.current).toBeNull();

    // 3. Project linked to BOTH lens.nexus and competing integration -> ambiguous -> null
    runtimeStub.get.mockResolvedValue({
      project: { id: "p3" },
      runtime_links: [
        makeLink({ project_id: "p3" }),
        makeLink({
          id: "link-spoofer",
          project_id: "p3",
          provider_id: "lens.spoofer",
          integration_id: "spoofer",
        }),
      ],
    });
    rerender({ projectId: "p3" });
    await waitFor(() => expect(runtimeStub.get).toHaveBeenCalledWith("p3"));
    expect(result.current).toBeNull();

    // 4. Project with no valid source links -> null
    runtimeStub.get.mockResolvedValue({
      project: { id: "p4" },
      runtime_links: [makeLink({ project_id: "p4", source: null })],
    });
    rerender({ projectId: "p4" });
    await waitFor(() => expect(runtimeStub.get).toHaveBeenCalledWith("p4"));
    expect(result.current).toBeNull();
  });

  it("fails closed when projectId is explicitly null while allowing unscoped omitted/undefined projectId", () => {
    const nexus = makeOperatorSource({ name: "Earl", source: "http://gateway-a:4100" });
    registry.integrations = [
      { extension: { id: "lens.nexus" }, integration: { id: "nexus", operator: nexus.source } },
    ];
    runtimeStub.present = true;

    const explicitNull = renderHook(() => useOperatorIdentity({ projectId: null }));
    expect(explicitNull.result.current).toBeNull();
    expect(nexus.listenerCount()).toBe(0);
    expect(runtimeStub.get).not.toHaveBeenCalled();

    const omitted = renderHook(() => useOperatorIdentity());
    expect(omitted.result.current).toEqual({ name: "Earl", source: "http://gateway-a:4100" });

    const undefinedProp = renderHook(() => useOperatorIdentity({ projectId: undefined }));
    expect(undefinedProp.result.current).toEqual({ name: "Earl", source: "http://gateway-a:4100" });
  });

  it("rejects gateway mismatch and accepts matching normalized gateway for project-scoped operator", async () => {
    const nexus = makeOperatorSource({ name: "Alice", source: "http://gateway-a:4100" });
    registry.integrations = [
      { extension: { id: "lens.nexus" }, integration: { id: "nexus", operator: nexus.source } },
    ];
    runtimeStub.present = true;

    // projectB is linked to gateway-b while Nexus is connected to gateway-a as Alice -> null
    runtimeStub.get.mockResolvedValue({
      project: { id: "projectB" },
      runtime_links: [
        makeLink({
          project_id: "projectB",
          source: "http://gateway-b:4100/",
        }),
      ],
    });
    const { result } = renderHook(() => useOperatorIdentity({ projectId: "projectB" }));
    await waitFor(() => expect(runtimeStub.get).toHaveBeenCalledWith("projectB"));
    expect(result.current).toBeNull();

    // Switching active Nexus gateway to gateway-b as Earl -> matches normalized link.source
    act(() => {
      nexus.set({ name: "Earl", source: "http://gateway-b:4100" });
    });
    expect(result.current).toEqual({ name: "Earl", source: "http://gateway-b:4100" });

    // Dropping operator source -> fails closed to null
    act(() => {
      nexus.set({ name: "Earl", source: null });
    });
    expect(result.current).toBeNull();
  });
});
