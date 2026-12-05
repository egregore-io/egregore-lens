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
import {
  hasStartedOperatorShell,
  isOperatorShellDrawerOpen,
  markOperatorSessionShellStarted,
  openOperatorShellDrawer,
  revealStartedOperatorShellDrawer,
  syncOperatorShellDrawer,
} from "./openFloatingShell";

const repo = { cwd: "/home/user/project" };
const endpointId = "local-shell:/home/user/project";
const sessionA = { ...repo, sessionKey: encodeURIComponent(JSON.stringify(["native", "session-a"])) };
const sessionB = { ...repo, sessionKey: encodeURIComponent(JSON.stringify(["native", "session-b"])) };

function openPreparedSession(layout: LayoutPort, options: typeof sessionA) {
  markOperatorSessionShellStarted(layout, options);
  return openOperatorShellDrawer(layout, options);
}

function shownTerminalEndpoints(layout: LayoutPort) {
  return surfaceIdsInTree(layout.state.regions.bottom.tree).flatMap((id) => {
    const endpoint = layout.state.surfaces[id]?.terminalBinding?.endpoint;
    return endpoint ? [endpoint] : [];
  });
}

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

describe("T-975 World Shell drawer", () => {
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

  it("follows two started sessions in the same drawer leaf, independently of their common cwd", () => {
    const port = mountLayout();
    let logs = "";
    act(() => { logs = port().openSurface({ kind: "logs", title: "Logs", regionAffinity: "bottom" }); });
    let a = "", b = "";
    act(() => { a = openPreparedSession(port(), sessionA)!.endpointId; });
    const leafIds = leaves(port().state.regions.bottom.tree).map((leaf) => leaf.id);
    act(() => { b = openPreparedSession(port(), sessionB)!.endpointId; });
    expect(a).toBe(`local-session-shell:${sessionA.sessionKey}`);
    expect(b).toBe(`local-session-shell:${sessionB.sessionKey}`);
    expect(shownTerminalEndpoints(port()).map((value) => value.endpointId)).toEqual([b]);

    const chat = port().state.regions.main.activeSurfaceId!;
    act(() => {
      port().focusSurface(chat);
      syncOperatorShellDrawer(port(), sessionA);
    });
    expect(port().state.activeSurfaceId).toBe(chat);
    expect(shownTerminalEndpoints(port()).map((value) => value.endpointId)).toEqual([a]);
    expect(leaves(port().state.regions.bottom.tree).map((leaf) => leaf.id)).toEqual(leafIds);
    expect(port().state.surfaces[logs].kind).toBe("logs");
    expect(port().state.floating).toEqual([]);

    act(() => syncOperatorShellDrawer(port(), sessionB));
    expect(port().state.activeSurfaceId).toBe(chat);
    expect(shownTerminalEndpoints(port()).map((value) => value.endpointId)).toEqual([b]);
    expect(leaves(port().state.regions.bottom.tree).map((leaf) => leaf.id)).toEqual(leafIds);
    expect(port().state.surfaces[logs].kind).toBe("logs");
  });

  it("hides A when an unstarted B is selected, never creates B on reveal, and resumes A", () => {
    const port = mountLayout();
    const initial = port().state;
    act(() => {
      syncOperatorShellDrawer(port(), sessionB);
      expect(revealStartedOperatorShellDrawer(port(), sessionB)).toBeNull();
    });
    expect(port().state).toBe(initial);

    let a = "";
    act(() => { a = openPreparedSession(port(), sessionA)!.endpointId; });
    const chat = port().state.regions.main.activeSurfaceId!;
    act(() => {
      port().focusSurface(chat);
      syncOperatorShellDrawer(port(), sessionB);
      expect(revealStartedOperatorShellDrawer(port(), sessionB)).toBeNull();
    });
    expect(port().state.regions.bottom.mode).toBe("closed");
    expect(shownTerminalEndpoints(port())).toEqual([]);
    expect(hasStartedOperatorShell(port(), sessionA.sessionKey)).toBe(true);
    expect(hasStartedOperatorShell(port(), sessionB.sessionKey)).toBe(false);
    act(() => syncOperatorShellDrawer(port(), sessionA));
    expect(shownTerminalEndpoints(port()).map((value) => value.endpointId)).toEqual([a]);
    expect(port().state.activeSurfaceId).toBe(chat);
  });

  it("preserves a manually hidden drawer and reattaches the started shell without carrying a cwd", () => {
    const port = mountLayout();
    act(() => {
      openPreparedSession(port(), sessionA);
      openPreparedSession(port(), sessionB);
      port().closeRegion("bottom");
      syncOperatorShellDrawer(port(), sessionA);
    });
    expect(port().state.regions.bottom.mode).toBe("closed");
    expect(shownTerminalEndpoints(port())).toEqual([]);
    act(() => expect(revealStartedOperatorShellDrawer(port(), sessionA)).not.toBeNull());
    act(() => openOperatorShellDrawer(port(), { ...sessionA, cwd: "/changed-project" }));
    expect(isOperatorShellDrawerOpen(port(), { ...sessionA, cwd: "/changed-project" })).toBe(true);
    expect(shownTerminalEndpoints(port())[0]?.metadata).toEqual({ operatorDrawer: true });
  });

  it("when the Shell is suspended, preserves Logs and respects an explicit drawer hide", () => {
    const port = mountLayout();
    let logs = "";
    act(() => {
      logs = port().openSurface({ kind: "logs", title: "Logs", regionAffinity: "bottom" });
      openPreparedSession(port(), sessionA);
      syncOperatorShellDrawer(port(), sessionB);
    });
    expect(port().state.regions.bottom.mode).toBe("open");
    expect(surfaceIdsInTree(port().state.regions.bottom.tree)).toEqual([logs]);

    act(() => {
      port().closeRegion("bottom");
      syncOperatorShellDrawer(port(), sessionA);
    });
    expect(port().state.regions.bottom.mode).toBe("closed");
    expect(shownTerminalEndpoints(port())).toEqual([]);
    expect(hasStartedOperatorShell(port(), sessionA.sessionKey)).toBe(true);
    expect(port().state.surfaces[logs].kind).toBe("logs");
  });

  it("does not borrow an opened session from another layout owner", () => {
    const first = mountLayout();
    const second = mountLayout();
    act(() => { openPreparedSession(first(), sessionA); });
    act(() => {
      syncOperatorShellDrawer(second(), sessionA);
      expect(revealStartedOperatorShellDrawer(second(), sessionA)).toBeNull();
    });
    expect(shownTerminalEndpoints(first())).toHaveLength(1);
    expect(shownTerminalEndpoints(second())).toHaveLength(0);
  });

  it("does not mark or project a Session Shell after refused preparation; a confirmed retry can open it", () => {
    const port = mountLayout();
    const before = port().state;
    const failed = { ...sessionA, cwd: "/deleted-link" };
    act(() => {
      expect(openOperatorShellDrawer(port(), failed)).toBeNull();
      syncOperatorShellDrawer(port(), failed);
      expect(revealStartedOperatorShellDrawer(port(), failed)).toBeNull();
    });
    expect(port().state).toBe(before);
    expect(hasStartedOperatorShell(port(), sessionA.sessionKey)).toBe(false);

    act(() => { expect(openPreparedSession(port(), { ...sessionA, cwd: "/fixed-link" })).not.toBeNull(); });
    expect(hasStartedOperatorShell(port(), sessionA.sessionKey)).toBe(true);
    expect(shownTerminalEndpoints(port())[0]?.metadata).toEqual({ operatorDrawer: true });
  });

  it("does not take an already-present layout projection as proof that a session Shell started", () => {
    const port = mountLayout();
    act(() => { port().openSurface(localShellOpenInput({ ...sessionA, operatorDrawer: true })); });
    expect(shownTerminalEndpoints(port())).toHaveLength(1);
    expect(isOperatorShellDrawerOpen(port(), sessionA)).toBe(false);
    act(() => syncOperatorShellDrawer(port(), sessionA));
    expect(shownTerminalEndpoints(port())).toEqual([]);
    expect(hasStartedOperatorShell(port(), sessionA.sessionKey)).toBe(false);
  });
});
