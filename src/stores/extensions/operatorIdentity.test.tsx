// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectOperatorIdentity, ProjectOperatorSource } from "@/ports";

const { registry } = vi.hoisted(() => ({
  registry: { integrations: [] as unknown[], revision: 0, listeners: new Set<() => void>() },
}));

vi.mock("./extensionHost", () => ({
  listRegisteredProjectIntegrations: () => registry.integrations,
  registeredExtensionsRevision: () => registry.revision,
  subscribeRegisteredExtensions: (listener: () => void) => {
    registry.listeners.add(listener);
    return () => registry.listeners.delete(listener);
  },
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

beforeEach(() => {
  registry.integrations = [];
  registry.revision += 1;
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
});
