// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import type { ProjectOperatorIdentity, ProjectOperatorSource } from "@/ports";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";

const { registry, runtimeStub } = vi.hoisted(() => {
  const makeRuntime = () => ({
    projects: {
      get: (id: string) => runtimeStub.get(id),
      getManager: (id: string) => runtimeStub.getManager(id),
    },
  });
  const runtimeStub = {
    get: vi.fn(),
    getManager: vi.fn(),
    present: false,
    makeRuntime,
    instance: null as ReturnType<typeof makeRuntime> | null,
  };
  runtimeStub.instance = makeRuntime();
  return {
    registry: { integrations: [] as unknown[], revision: 0, listeners: new Set<() => void>() },
    runtimeStub,
  };
});

vi.mock("./extensionHost", () => ({
  listRegisteredProjectIntegrations: () => registry.integrations,
  registeredExtensionsRevision: () => registry.revision,
  subscribeRegisteredExtensions: (listener: () => void) => {
    registry.listeners.add(listener);
    return () => registry.listeners.delete(listener);
  },
}));

vi.mock("@/runtime", () => ({
  useLensRuntimeOptional: () => (runtimeStub.present ? runtimeStub.instance : null),
}));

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
    target_id: "a_triage",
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
  runtimeStub.instance = runtimeStub.makeRuntime();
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
    const op = makeOperatorSource({ name: "Owner" });
    registry.integrations = [
      { extension: { id: "lens.nexus" }, integration: { id: "nexus", operator: op.source } },
    ];
    const { result, rerender, unmount } = renderHook(() => useOperatorIdentity());
    expect(result.current).toEqual({ name: "Owner" });
    expect(op.listenerCount()).toBe(1);

    const firstSnap = result.current;
    rerender();
    expect(result.current).toBe(firstSnap);

    act(() => {
      op.set({ name: "Operator" });
    });
    expect(result.current).toEqual({ name: "Operator" });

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
    const healthy = makeOperatorSource({ name: "Owner" });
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
    expect(result.current).toEqual({ name: "Owner" });
  });

  it("ignores competing untrusted integrations registered before lens.nexus and returns null when lens.nexus is absent", () => {
    const spoofer = makeOperatorSource({ name: "Spoofer" });
    const nexus = makeOperatorSource({ name: "Owner" });

    // Competing integration only -> null
    registry.integrations = [
      { extension: { id: "lens.spoofer" }, integration: { id: "spoofer", operator: spoofer.source } },
    ];
    const { result, rerender } = renderHook(() => useOperatorIdentity());
    expect(result.current).toBeNull();
    expect(spoofer.listenerCount()).toBe(0);

    // Competing integration registered FIRST, trusted lens.nexus registered AFTER -> picks Owner
    act(() => {
      registry.integrations = [
        { extension: { id: "lens.spoofer" }, integration: { id: "spoofer", operator: spoofer.source } },
        { extension: { id: "lens.nexus" }, integration: { id: "nexus", operator: nexus.source } },
      ];
      notifyRegistry();
    });
    rerender();
    expect(result.current).toEqual({ name: "Owner" });
    expect(spoofer.listenerCount()).toBe(0);
    expect(nexus.listenerCount()).toBe(1);
  });

  it("requires unambiguous trusted lens.nexus link when projectId is provided", async () => {
    const spoofer = makeOperatorSource({ name: "Spoofer" });
    const nexus = makeOperatorSource({ name: "Owner", source: "http://127.0.0.1:4100" });
    registry.integrations = [
      { extension: { id: "lens.spoofer" }, integration: { id: "spoofer", operator: spoofer.source } },
      { extension: { id: "lens.nexus" }, integration: { id: "nexus", operator: nexus.source } },
    ];
    runtimeStub.present = true;

    // 1. Project linked exclusively to lens.nexus on matching gateway -> returns Owner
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
      expect(result.current).toEqual({ name: "Owner", source: "http://127.0.0.1:4100" }),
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
    const nexus = makeOperatorSource({ name: "Owner", source: "http://gateway-a:4100" });
    registry.integrations = [
      { extension: { id: "lens.nexus" }, integration: { id: "nexus", operator: nexus.source } },
    ];
    runtimeStub.present = true;

    const explicitNull = renderHook(() => useOperatorIdentity({ projectId: null }));
    expect(explicitNull.result.current).toBeNull();
    expect(nexus.listenerCount()).toBe(0);
    expect(runtimeStub.get).not.toHaveBeenCalled();

    const omitted = renderHook(() => useOperatorIdentity());
    expect(omitted.result.current).toEqual({ name: "Owner", source: "http://gateway-a:4100" });

    const undefinedProp = renderHook(() => useOperatorIdentity({ projectId: undefined }));
    expect(undefinedProp.result.current).toEqual({ name: "Owner", source: "http://gateway-a:4100" });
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

    // Switching active Nexus gateway to gateway-b as Owner -> matches normalized link.source
    act(() => {
      nexus.set({ name: "Owner", source: "http://gateway-b:4100" });
    });
    expect(result.current).toEqual({ name: "Owner", source: "http://gateway-b:4100" });

    // Dropping operator source -> fails closed to null
    act(() => {
      nexus.set({ name: "Owner", source: null });
    });
    expect(result.current).toBeNull();
  });

  it("drops operator proof immediately during held refresh/unlink and same-ID runtime replacement", async () => {
    const nexus = makeOperatorSource({ name: "Owner", source: "http://127.0.0.1:4100" });
    registry.integrations = [
      { extension: { id: "lens.nexus" }, integration: { id: "nexus", operator: nexus.source } },
    ];
    runtimeStub.present = true;
    runtimeStub.get.mockResolvedValue({
      project: { id: "p1" },
      runtime_links: [makeLink()],
    });

    const { result, rerender } = renderHook(
      ({ projectId }: { projectId: string | null }) => useOperatorIdentity({ projectId }),
      { initialProps: { projectId: "p1" } },
    );
    await waitFor(() =>
      expect(result.current).toEqual({ name: "Owner", source: "http://127.0.0.1:4100" }),
    );

    // Held refresh (e.g., in-flight unlink): drops to null immediately while pending
    let resolveRefresh!: (value: { project: { id: string }; runtime_links: ProjectRuntimeLink[] }) => void;
    runtimeStub.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    act(() => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p1" } }));
    });
    expect(result.current).toBeNull();
    await waitFor(() => expect(resolveRefresh).toBeTypeOf("function"));
    expect(result.current).toBeNull();

    // If unlink completes (no links left), remains null
    await act(async () => {
      resolveRefresh({ project: { id: "p1" }, runtime_links: [] });
    });
    expect(result.current).toBeNull();

    // Restore settled link on runtime 1
    runtimeStub.get.mockResolvedValue({
      project: { id: "p1" },
      runtime_links: [makeLink()],
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id: "p1" } }));
    });
    expect(result.current).toEqual({ name: "Owner", source: "http://127.0.0.1:4100" });

    // Same-ID runtime replacement with held fetch: drops to null immediately, then recovers on settle
    let resolveRuntime2!: (value: { project: { id: string }; runtime_links: ProjectRuntimeLink[] }) => void;
    runtimeStub.instance = runtimeStub.makeRuntime();
    runtimeStub.get.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRuntime2 = resolve;
        }),
    );
    rerender({ projectId: "p1" });
    expect(result.current).toBeNull();
    await waitFor(() => expect(resolveRuntime2).toBeTypeOf("function"));
    expect(result.current).toBeNull();

    await act(async () => {
      resolveRuntime2({ project: { id: "p1" }, runtime_links: [makeLink()] });
    });
    expect(result.current).toEqual({ name: "Owner", source: "http://127.0.0.1:4100" });
  });

  it("never matches a 260-char operator URL sharing a 256-char prefix with a 256-char linked URL", async () => {
    const prefix = "http://127.0.0.1:4100/";
    const url256 = `${prefix}${"a".repeat(256 - prefix.length)}`;
    const url260 = `${url256}bbbb`;
    expect(url256.length).toBe(256);
    expect(url260.length).toBe(260);

    const nexus = makeOperatorSource({ name: "Owner", source: url260 });
    registry.integrations = [
      { extension: { id: "lens.nexus" }, integration: { id: "nexus", operator: nexus.source } },
    ];
    runtimeStub.present = true;
    runtimeStub.get.mockResolvedValue({
      project: { id: "p1" },
      runtime_links: [makeLink({ source: url256 })],
    });

    const { result } = renderHook(() => useOperatorIdentity({ projectId: "p1" }));
    await waitFor(() => expect(runtimeStub.get).toHaveBeenCalledWith("p1"));
    expect(result.current).toBeNull();

    // Host-rejected overlong URL forwarded as source: null also fails closed
    act(() => {
      nexus.set({ name: "Owner", source: null });
    });
    expect(result.current).toBeNull();

    // Exact 256-char URL matches
    act(() => {
      nexus.set({ name: "Owner", source: url256 });
    });
    expect(result.current).toEqual({ name: "Owner", source: url256 });
  });
});
