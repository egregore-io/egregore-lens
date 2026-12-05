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
