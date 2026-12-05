// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { LayoutPort } from "@/ports";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { localShellOpenInput } from "@/ui/terminal/localShell";
import { leaves, surfaceIdsInTree } from "@/ui/workbench/protocol";
import { isOperatorShellDrawerOpen, openOperatorShellDrawer } from "./openFloatingShell";

const repo = { cwd: "/home/user/project" };
const endpointId = "local-shell:/home/user/project";

function mountLayout() {
  installLensRuntime(createTestRuntime());
  let port: LayoutPort;
  function Capture() {
    port = useLayoutPort();
    return null;
  }
  render(
    <WorkbenchEngineProvider>
      <LayoutStoreProvider ephemeral>
        <Capture />
      </LayoutStoreProvider>
    </WorkbenchEngineProvider>,
  );
  return () => port;
}

describe("regression World Shell drawer", () => {
  afterEach(cleanup);

  it("opens the existing bottom region, and same-tick clicks and reopening a hidden drawer reuse one exact pane", () => {
    const port = mountLayout();
    const main = port().state.regions.main;
    const right = port().state.regions.right;
    let opened!: NonNullable<ReturnType<typeof openOperatorShellDrawer>>;
    act(() => {
      opened = openOperatorShellDrawer(port(), repo)!;
      expect(openOperatorShellDrawer(port(), repo)).toEqual(opened);
    });
    expect(opened.endpointId).toBe(endpointId);
    expect(port().state.regions.bottom.mode).toBe("open");
    expect(surfaceIdsInTree(port().state.regions.bottom.tree)).toEqual([opened.surfaceId]);
    expect(port().state.surfaces[opened.surfaceId]?.terminalBinding?.endpoint.metadata)
      .toEqual({ cwd: repo.cwd, operatorDrawer: true });
    expect(port().state.regions.main).toEqual(main);
    expect(port().state.regions.right).toEqual(right);
    expect(port().state.floating).toEqual([]);

    act(() => port().closeRegion("bottom"));
    expect(isOperatorShellDrawerOpen(port(), repo)).toBe(false);
    act(() => expect(openOperatorShellDrawer(port(), repo)).toEqual(opened));
    expect(isOperatorShellDrawerOpen(port(), repo)).toBe(true);
    expect(port().state.regions.bottom.activeSurfaceId).toBe(opened.surfaceId);
    expect(surfaceIdsInTree(port().state.regions.bottom.tree)).toEqual([opened.surfaceId]);
  });

  it.each(["floating", "right", "hidden right"] as const)(
    "reuses the original surface and exact endpoint from %s without losing Logs",
    (target) => {
      const port = mountLayout();
      let shell = "", logs = "";
      act(() => {
        const oldShell = localShellOpenInput(repo);
        shell = target === "floating"
          ? port().openFloatingSurface(oldShell)
          : port().openSurface(oldShell);
        if (target === "hidden right") port().closeRegion("right");
        logs = port().openSurface({ kind: "logs", title: "Logs", regionAffinity: "bottom" });
      });
      expect(port().state.surfaces[shell].terminalBinding?.endpoint.metadata).toEqual({ cwd: repo.cwd });
      const main = port().state.regions.main;

      act(() => expect(openOperatorShellDrawer(port(), repo)).toEqual({ surfaceId: shell, endpointId }));
      expect(port().state.regions.bottom.mode).toBe("open");
      expect(port().state.regions.bottom.activeSurfaceId).toBe(shell);
      expect(surfaceIdsInTree(port().state.regions.bottom.tree)).toEqual([logs, shell]);
      expect(leaves(port().state.regions.bottom.tree)).toHaveLength(2);
      expect(port().state.surfaces[logs].kind).toBe("logs");
      expect(port().state.surfaces[shell].terminalBinding?.endpoint.metadata)
        .toEqual({ cwd: repo.cwd, operatorDrawer: true });
      expect(port().state.floating).toHaveLength(0);
      expect(surfaceIdsInTree(port().state.regions.right.tree)).not.toContain(shell);
      expect(surfaceIdsInTree(port().state.regions.right.previousTree ?? null)).not.toContain(shell);
      expect(port().state.regions.main).toEqual(main);
    },
  );

  it("upgrades the unopened legacy Shell in its drawer leaf and keeps the Logs leaf", () => {
    const port = mountLayout();
    let placeholder = "", logs = "", formerLeaves: string[] = [];
    act(() => {
      port().openRegion("bottom");
      placeholder = port().getState!().regions.bottom.activeSurfaceId!;
      expect(port().getState!().surfaces[placeholder].kind).toBe("shell");
      logs = port().openSurface({ kind: "logs", title: "Logs", regionAffinity: "bottom" });
      formerLeaves = leaves(port().getState!().regions.bottom.tree).map((leaf) => leaf.id);
      port().closeRegion("bottom");
    });
    let shell = "";
    act(() => { shell = openOperatorShellDrawer(port(), repo)!.surfaceId; });
    expect(leaves(port().state.regions.bottom.tree).map((leaf) => leaf.id)).toEqual(formerLeaves);
    expect(surfaceIdsInTree(port().state.regions.bottom.tree)).toEqual([shell, logs]);
    expect(port().state.surfaces[placeholder]).toBeUndefined();
    expect(port().state.surfaces[shell].terminalBinding?.endpoint.endpointId).toBe(endpointId);
  });

  it("does not take over Coding Mode's exclusive bottom Shell", () => {
    const port = mountLayout();
    let codingShell = "";
    act(() => {
      codingShell = port().openSurface({
        kind: "shell", title: "Coding Terminal", regionAffinity: "bottom", regionClaim: "exclusive",
        exit: { kind: "deactivate-view", viewId: "coding" },
      });
    });
    const before = port().state;
    act(() => expect(openOperatorShellDrawer(port(), repo)).toBeNull());
    expect(port().state).toBe(before);
    expect(port().state.regions.bottom.activeSurfaceId).toBe(codingShell);
    expect(port().state.surfaces[codingShell].kind).toBe("shell");
  });
});
