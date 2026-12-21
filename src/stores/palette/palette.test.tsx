// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import type { PaletteItem, PaletteItemSource } from "@/ports/palette";
import {
  __resetPaletteStoreForTest,
  refreshPaletteItemSources,
  registerPaletteItemSource,
  usePaletteItems,
} from "./index";

afterEach(() => {
  __resetPaletteStoreForTest();
});

describe("palette store", () => {
  it("namespaces item ids by plugin and fences run() after unregistration", () => {
    const runSpy = vi.fn();
    let listeners = new Set<() => void>();
    let rows: PaletteItem[] = [
      { id: "scout", kind: "person", label: "scout", run: runSpy },
    ];
    const source: PaletteItemSource = {
      getSnapshot: () => rows,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };

    const unbind = registerPaletteItemSource("lens.nexus", source);
    const { result } = renderHook(() => usePaletteItems());

    expect(result.current).toHaveLength(1);
    expect(result.current[0]!.id).toBe("lens.nexus:scout");

    const captured = result.current[0]!;
    captured.run();
    expect(runSpy).toHaveBeenCalledTimes(1);

    act(() => {
      unbind();
    });
    expect(result.current).toHaveLength(0);

    // Stale reference must not invoke the retired plugin's callback.
    captured.run();
    expect(runSpy).toHaveBeenCalledTimes(1);
  });

  it("triggers refresh on registered sources and surfaces async refresh failures", async () => {
    const onError = vi.fn();
    const failure = new Error("gateway unreachable");
    const refresh = vi.fn().mockRejectedValueOnce(failure);
    const source: PaletteItemSource = {
      getSnapshot: () => [],
      subscribe: () => () => {},
      refresh,
    };

    registerPaletteItemSource("lens.nexus", source, onError);
    refreshPaletteItemSources();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(failure);
  });
});
