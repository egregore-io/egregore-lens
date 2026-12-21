// @vitest-environment jsdom
// (item 6), through the real layout store: Split right on Visitor,
// then the original Visitor tab dropped on the new pane's strip. The pane keeps
// its own Visitor tab, focused, and the store flashes it (the same reveal cue a
// jump to an already-open tab uses); the dropped duplicate is closed.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { WORKBENCH_SURFACE_REVEALED } from "@/stores/workbench/layout/surfaceReveal";
import { leafTabIds, surfaceOpenInputFromInstance, treeLeaves, type SurfaceOpenInput } from "@/ui/workbench/protocol";

const scribe: SurfaceOpenInput = {
  kind: "extension",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-conversation",
  title: "Planner",
  chatBinding: {
    resolverId: "lens.nexus.conversation",
    target: { mode: "session", gatewayUrl: "ws://gw", agentId: "a-planner", sessionId: "s-planner" },
  },
};

let port: ReturnType<typeof useLayoutPort> | null = null;
function Probe() {
  port = useLayoutPort();
  return null;
}

beforeEach(() => {
  installLensRuntime(createTestRuntime({} as never));
});
afterEach(async () => {
  cleanup();
  port = null;
  await act(async () => undefined);
});

describe("a drop onto a pane holding the same thing", () => {
  it("focuses and flashes the pane's own tab and closes the duplicate", async () => {
    render(
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <LayoutStoreProvider ephemeral>
            <Probe />
          </LayoutStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>,
    );
    const layout = port!;
    const read = () => layout.getState?.() ?? layout.state;
    let original = "";
    act(() => { original = layout.openTab!(scribe) ?? ""; });
    expect(original).toBeTruthy();
    let clone = "";
    act(() => { clone = layout.splitSurface(original, "row", surfaceOpenInputFromInstance(read().surfaces[original]!)) ?? ""; });
    expect(clone).toBeTruthy();
    const paneB = treeLeaves(read().regions.main.tree).find((leaf) => leafTabIds(leaf).includes(clone))!;
    const revealed: string[] = [];
    const onReveal = (event: Event) => revealed.push(String((event as CustomEvent<unknown>).detail));
    window.addEventListener(WORKBENCH_SURFACE_REVEALED, onReveal);
    try {
      act(() => layout.moveTab!(original, { kind: "tab", leafId: paneB.id }));
    } finally {
      window.removeEventListener(WORKBENCH_SURFACE_REVEALED, onReveal);
    }
    const after = read();
    const pane = treeLeaves(after.regions.main.tree).find((leaf) => leaf.id === paneB.id)!;
    expect(leafTabIds(pane)).toEqual([clone]);
    expect(after.surfaces[original]).toBeUndefined();
    expect(after.activeSurfaceId).toBe(clone);
    expect(revealed).toEqual([clone]);
  });
});
