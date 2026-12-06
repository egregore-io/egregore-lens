// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { LayoutPort } from "@/ports";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { SurfaceFrameContext } from "@/ui/workbench/frame/surfaceHeader";
import { markOperatorSessionShellStarted, openOperatorShellDrawer, hasStartedOperatorShell } from "./openFloatingShell";
import { operatorSessionShellKey, selectedOperatorShellSession, useOperatorShellSelection } from "./operatorSessionSelection";

afterEach(cleanup);

it("keys only real session identity, not the display name or project, and separates colliding source IDs", () => {
  const one = {
    kind: "linked" as const, gatewayUrl: "https://one", agentId: "same-agent", sessionId: "same-session",
  };
  const keys = [
    one,
    { ...one, node: "peer" },
    { ...one, gatewayUrl: "https://two" },
    { ...one, sessionId: "other-session" },
    { kind: "native" as const, sessionId: "same-session" },
  ].map(operatorSessionShellKey);
  expect(new Set(keys).size).toBe(keys.length);
  expect(operatorSessionShellKey({ ...one })).toBe(keys[0]);
  expect(operatorSessionShellKey({ ...one, sessionId: "" })).toBeNull();
  expect(operatorSessionShellKey({ ...one, gatewayUrl: "" })).toBeNull();
});

it("only the selected chat drives the drawer, and switching away and back retires an old approval's selection", () => {
  installLensRuntime(createTestRuntime());
  let layout!: LayoutPort;
  let a!: string, b!: string;
  const first = operatorSessionShellKey({ kind: "native", sessionId: "a" })!;
  const second = operatorSessionShellKey({ kind: "native", sessionId: "b" })!;
  function Chat({ sessionKey }: { sessionKey: string }) {
    useOperatorShellSelection(sessionKey);
    return null;
  }
  function Capture() {
    layout = useLayoutPort();
    return <>{layout.state.surfaces[a] && layout.state.surfaces[b] && <>
      <SurfaceFrameContext.Provider value={{ key: a, placement: "main", underAppHeader: false }}>
        <Chat sessionKey={first} />
      </SurfaceFrameContext.Provider>
      <SurfaceFrameContext.Provider value={{ key: b, placement: "rail", underAppHeader: false }}>
        <Chat sessionKey={second} />
      </SurfaceFrameContext.Provider>
    </>}</>;
  }
  render(<WorkbenchEngineProvider><LayoutStoreProvider ephemeral><Capture /></LayoutStoreProvider></WorkbenchEngineProvider>);
  act(() => {
    a = layout.state.regions.main.activeSurfaceId!;
    b = layout.openSurface({ kind: "logs", title: "Chat test seat B", regionAffinity: "right" });
    layout.focusSurface(a);
  });
  const approvalOwner = selectedOperatorShellSession(layout);
  expect(approvalOwner?.sessionKey).toBe(first);
  act(() => {
    markOperatorSessionShellStarted(layout, { sessionKey: first });
    openOperatorShellDrawer(layout, { sessionKey: first });
  });
  expect(selectedOperatorShellSession(layout)).toBe(approvalOwner);
  expect(layout.state.regions.bottom.mode).toBe("open");
  act(() => layout.focusSurface(b));
  expect(selectedOperatorShellSession(layout)?.sessionKey).toBe(second);
  expect(hasStartedOperatorShell(layout, second)).toBe(false);
  expect(layout.state.regions.bottom.tree).toBeNull();
  act(() => layout.focusSurface(a));
  expect(selectedOperatorShellSession(layout)?.sessionKey).toBe(first);
  expect(selectedOperatorShellSession(layout)).not.toBe(approvalOwner);
  const shell = layout.state.regions.bottom.activeSurfaceId!;
  expect(layout.state.surfaces[shell]?.terminalBinding?.endpoint.endpointId).toBe(`local-session-shell:${first}`);
  expect(layout.state.activeSurfaceId).toBe(a);
});

it("follows the main chat when its exact Brief receives focus, but does not let an inspector or background chat take ownership", () => {
  installLensRuntime(createTestRuntime());
  const owner = (id: string) => ({
    kind: "linked" as const, gatewayUrl: "http://localhost:1", agentId: `agent-${id}`, sessionId: id,
  });
  const a = operatorSessionShellKey(owner("a"))!;
  const b = operatorSessionShellKey(owner("b"))!;
  const c = operatorSessionShellKey(owner("c"))!;
  let layout!: LayoutPort;
  let mainId: string, chatRight: string;
  function Chat({ sessionKey }: { sessionKey: string }) {
    useOperatorShellSelection(sessionKey);
    return null;
  }
  function Capture() {
    layout = useLayoutPort();
    const id = layout.state.regions.main.activeSurfaceId!;
    return <>
      <SurfaceFrameContext.Provider value={{ key: id, placement: "main", underAppHeader: false }}>
        <Chat sessionKey={layout.state.surfaces[id]?.params?.sessionId === "b" ? b : a} />
      </SurfaceFrameContext.Provider>
      {chatRight && <SurfaceFrameContext.Provider value={{ key: chatRight, placement: "rail", underAppHeader: false }}>
        <Chat sessionKey={c} />
      </SurfaceFrameContext.Provider>}
    </>;
  }
  render(<WorkbenchEngineProvider><LayoutStoreProvider ephemeral><Capture /></LayoutStoreProvider></WorkbenchEngineProvider>);
  const setMain = (id: string) => {
    mainId = layout.convertSurface(mainId, {
      kind: "extension", title: id, regionAffinity: "main", presentation: "chat",
      extensionId: "lens.nexus", extensionSurfaceId: "nexus-conversation", params: owner(id),
    });
    layout.focusSurface(mainId);
  };
  const openBrief = (id: string, params = owner(id)) => layout.openSurface({
    kind: "extension", title: `Brief ${id}`, regionAffinity: "right", presentation: "inspector",
    extensionId: "lens.nexus", extensionSurfaceId: "nexus-agent-brief", params,
  });
  const shownEndpoint = () => layout.getState!().surfaces[layout.getState!().regions.bottom.activeSurfaceId ?? ""]
    ?.terminalBinding?.endpoint.endpointId;
  act(() => {
    mainId = layout.state.regions.main.activeSurfaceId!;
    setMain("a");
  });
  const previous = selectedOperatorShellSession(layout);
  expect(previous?.sessionKey).toBe(a);
  act(() => {
    markOperatorSessionShellStarted(layout, { sessionKey: a });
    markOperatorSessionShellStarted(layout, { sessionKey: b });
    openOperatorShellDrawer(layout, { sessionKey: a });
  });
  expect(shownEndpoint()).toBe(`local-session-shell:${a}`);
  act(() => {
    setMain("b");
    openBrief("b", { ...owner("b"), gatewayUrl: "http://elsewhere:1" });
  });
  expect(selectedOperatorShellSession(layout)).toBeUndefined();
  expect(shownEndpoint()).toBe(`local-session-shell:${a}`);
  act(() => { openBrief("b"); });
  expect(layout.state.activeRegionId).toBe("right");
  expect(selectedOperatorShellSession(layout)?.sessionKey).toBe(b);
  expect(selectedOperatorShellSession(layout)).not.toBe(previous);
  expect(shownEndpoint()).toBe(`local-session-shell:${b}`);

  act(() => {
    chatRight = layout.openSurface({ kind: "logs", title: "Independent right chat test seat", regionAffinity: "right" });
  });
  expect(selectedOperatorShellSession(layout)?.sessionKey).toBe(c);
});
