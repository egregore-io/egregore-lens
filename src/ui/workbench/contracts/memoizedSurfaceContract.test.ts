import { describe, expect, it } from "vitest";
import { surfaceContractFor } from "./memoizedSurfaceContract";
import type { SurfaceInstanceStateContract } from "./surfaceInstanceState";
import type { SurfaceInstance } from "../protocol/tiling";

const surface = (over: Partial<SurfaceInstance> = {}): SurfaceInstance => ({
  id: "s1",
  kind: "chat",
  title: "Chat",
  closePolicy: "close-leaf",
  regionAffinity: "main",
  ...over,
});

const instanceState = (count: number): SurfaceInstanceStateContract => ({
  snapshot: Object.freeze({ count }),
  patch() {},
  reset() {},
});

describe("surfaceContractFor", () => {
  it("returns the SAME contract object for the same record + inputs", () => {
    const s = surface();
    const a = surfaceContractFor({ surface: s, active: true });
    const b = surfaceContractFor({ surface: s, active: true });
    expect(b).toBe(a);
  });

  it("returns a NEW contract when `active` flips", () => {
    const s = surface();
    const a = surfaceContractFor({ surface: s, active: true });
    const b = surfaceContractFor({ surface: s, active: false });
    expect(b).not.toBe(a);
    expect(b.active).toBe(false);
  });

  it("returns a NEW contract for a different surface record (same id, cloned)", () => {
    const a = surfaceContractFor({ surface: surface(), active: true });
    const b = surfaceContractFor({ surface: surface(), active: true });
    expect(b).not.toBe(a);
  });

  it("holds when a stable layoutActions object is reused", () => {
    const s = surface();
    const layoutActions = { focusSurface() {} };
    const a = surfaceContractFor({ surface: s, active: true, layoutActions });
    const b = surfaceContractFor({ surface: s, active: true, layoutActions });
    expect(b).toBe(a);
  });

  it("busts when the layoutActions object identity changes", () => {
    const s = surface();
    const a = surfaceContractFor({ surface: s, active: true, layoutActions: { focusSurface() {} } });
    const b = surfaceContractFor({ surface: s, active: true, layoutActions: { focusSurface() {} } });
    expect(b).not.toBe(a);
  });

  it("busts when the scoped instance-state contract identity changes", () => {
    const s = surface();
    const firstState = instanceState(1);
    const secondState = instanceState(9);
    const first = surfaceContractFor({
      surface: s,
      active: true,
      instanceState: firstState,
    });
    const second = surfaceContractFor({
      surface: s,
      active: true,
      instanceState: secondState,
    });

    expect(first.instanceState).toBe(firstState);
    expect(second.instanceState).toBe(secondState);
    expect(second).not.toBe(first);
  });

  it("keeps DISTINCT call-site signatures for one record without evicting each other", () => {
    // Mirrors AppHeader (header-only) vs TiledWorkbench (with layout actions)
    // building a contract for the SAME active surface record on one render. A
    // single-entry cache would let them evict each other every render.
    const s = surface();
    const layoutActions = { focusSurface() {} };
    const plain = surfaceContractFor({ surface: s, active: true });
    const withCmds = surfaceContractFor({ surface: s, active: true, layoutActions });
    expect(withCmds).not.toBe(plain); // different inputs → different contracts
    // Re-querying each signature returns its OWN cached contract (no eviction).
    expect(surfaceContractFor({ surface: s, active: true })).toBe(plain);
    expect(surfaceContractFor({ surface: s, active: true, layoutActions })).toBe(withCmds);
  });

  it("produces a contract equal in shape to the unmemoized builder", () => {
    const s = surface();
    const memo = surfaceContractFor({ surface: s, active: true });
    expect(memo.identity.surfaceId).toBe("s1");
    expect(memo.active).toBe(true);
    expect(memo.chrome.regionId).toBe("main");
  });
});
