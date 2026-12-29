// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { startTransition, useLayoutEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider, useSurfaceInstanceStateContract, useWorkbenchEngine } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "../layoutStore";
import { deserializeLayout } from "../persistence";
import { RegionErrorBoundary } from "@/ui/workbench/layout/RegionErrorBoundary";
import { RegionFrame } from "@/ui/workbench/layout/RegionFrame";
import { buildChromeContract } from "@/ui/workbench/contracts";
import {
  getSurfaceContribution,
  registerSurface,
  resolveSurface,
  unregisterSurface,
} from "@/ui/workbench/surfaces";
import {
  createDefaultLayout,
  createIdFactory,
  treeLeaves,
  leafTabIds,
  surfaceOpenInputFromInstance,
  type SurfaceInstance,
  type SurfaceOpenInput,
} from "@/ui/workbench/protocol";

afterEach(cleanup);
const chat = (i: number): SurfaceOpenInput => ({
  kind: "extension", extensionId: "lens.nexus", extensionSurfaceId: "nexus-conversation", title: "Chat " + i,
  chatBinding: { resolverId: "lens.nexus.conversation",
    target: { mode: "session", gatewayUrl: "ws://gw", agentId: "a-" + i, sessionId: "s-" + i } },
});

function Pane({ id }: { id: string }) {
  useSurfaceInstanceStateContract(id);
  return <output>{id}</output>;
}

it("hands off chat tabs without a render of a disposed surface", () => {
  const ports: Record<string, ReturnType<typeof useLayoutPort>> = {};
  const errors: string[] = [];
  function Layout({ name }: { name: string }) {
    const port = useLayoutPort();
    ports[name] = port;
    return Object.keys(port.state.surfaces).map(id =>
      <RegionErrorBoundary key={id} label={id}><Pane id={id} /></RegionErrorBoundary>);
  }
  const onError = (event: ErrorEvent) => { errors.push(event.message); };
  const onRejection = (event: PromiseRejectionEvent) => { errors.push(String(event.reason)); };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  const runtime = createTestRuntime();
  try {
    const view = render(<LensRuntimeProvider runtime={runtime}>
      {["main", "popup"].map(name => <WorkbenchEngineProvider key={name}>
        <LayoutStoreProvider ephemeral windowId={name}><Layout name={name} /></LayoutStoreProvider>
      </WorkbenchEngineProvider>)}
    </LensRuntimeProvider>);
    function transfer(id: string, from: string, to: string) {
      const input = surfaceOpenInputFromInstance(ports[from].state.surfaces[id]!);
      act(() => startTransition(() => {
        ports[to].adoptTabs!([{ ...input, surfaceId: id }]);
        ports[from].releaseTabs!([id]);
      }));
      expect(ports[from].state.surfaces[id]).toBeUndefined();
      expect(ports[to].state.surfaces[id]?.id).toBe(id);
      expect(view.getAllByText(id)).toHaveLength(1);
    }
    for (let i = 0; i < 40; i++) {
      let opened = "";
      act(() => startTransition(() => { opened = ports.main.openTab!(chat(i))!; }));
      expect(view.getByText(opened)).toBeTruthy();
      expect(errors).toEqual([]);
      act(() => { ports.main.openTab!(chat(100 + i), { asTab: true }); });
      const leaf = treeLeaves(ports.main.state.regions.main.tree).find(tile => leafTabIds(tile).includes(opened))!;
      act(() => { ports.main.moveTab!(opened, { kind: "split", edge: "right", leafId: leaf.id }); });
      transfer(opened, "main", "popup");
      transfer(opened, "popup", "main");
      act(() => { ports.main.closeSurface(opened); });
      expect(view.queryByRole("alert")).toBeNull();
      expect(errors).toEqual([]);
    }
  } finally {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  }
});

it("remounts only the failed pane when Open again is pressed", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const expected = (event: ErrorEvent) => {
    if (event.error?.message === "test failure") event.preventDefault();
  };
  window.addEventListener("error", expected);
  let broken = true;
  function Body() {
    if (broken) throw new Error("test failure");
    return <p>Recovered</p>;
  }
  try {
    const view = render(<><input aria-label="Other pane" /><RegionErrorBoundary><Body /></RegionErrorBoundary></>);
    const input = view.getByLabelText("Other pane") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "still editing" } });
    broken = false;
    fireEvent.click(view.getByRole("button", { name: "Open again" }));
    expect(view.getByText("Recovered")).toBeTruthy();
    expect(view.getByLabelText("Other pane")).toBe(input);
    expect(input.value).toBe("still editing");
  } finally {
    window.removeEventListener("error", expected);
    log.mockRestore();
  }
});

it("keeps right-side tabs stable across rapid open, close, move, unmount patches, and crash restore", () => {
  const prevExt = getSurfaceContribution("extension");
  const prevFiles = getSurfaceContribution("files");
  const pendingCallbacks: Array<() => void> = [];
  const log = vi.spyOn(console, "error").mockImplementation(() => {});

  function PatchOnUnmountSurface({
    surface,
    contract,
  }: {
    surface: SurfaceInstance;
    contract: { instanceState: { snapshot: Record<string, unknown>; patch: (p: { lastSeen: string }) => void } };
  }) {
    const stateRef = { current: contract.instanceState };
    useLayoutEffect(() => {
      if (stateRef.current.snapshot.lastSeen !== surface.id) {
        stateRef.current.patch({ lastSeen: surface.id });
      }
      pendingCallbacks.push(() => stateRef.current.patch({ lastSeen: `${surface.id}:late` }));
      return () => {
        // Simulates a pane writing scroll/selection state during unmount cleanup
        // after reconcile() has already disposed this surface record.
        stateRef.current.patch({ lastSeen: `${surface.id}:unmount` });
      };
    }, [surface.id]);
    return <div data-testid={`pane-${surface.id}`}>{surface.title}</div>;
  }

  registerSurface({
    kind: "extension",
    title: (s) => s.title,
    defaultRegion: "right",
    closePolicy: () => "close-region-if-last",
    render: ({ surface, contract }) => (
      <PatchOnUnmountSurface surface={surface} contract={contract} />
    ),
  });
  registerSurface({
    kind: "files",
    title: (s) => s.title,
    defaultRegion: "right",
    closePolicy: () => "close-region-if-last",
    render: ({ surface, contract }) => (
      <PatchOnUnmountSurface surface={surface} contract={contract} />
    ),
  });

  // Crash-restore fixture: right region was closed with a dangling id in previousTree,
  // and another snapshot has a corrupted key/id mismatch that must be rejected cleanly.
  const baseLayout = createDefaultLayout(createIdFactory());
  const corrupted = {
    ...baseLayout,
    surfaces: {
      ...baseLayout.surfaces,
      "surface-wrong-key": {
        id: "surface-different-id",
        kind: "extension",
        title: "Corrupted",
        closePolicy: "close-region-if-last",
        regionAffinity: "right",
      },
    },
  };
  expect(deserializeLayout(JSON.stringify(corrupted))).toBeNull();

  const survivingRight: SurfaceInstance = {
    id: "surface-right-surviving",
    kind: "files",
    title: "Surviving files",
    closePolicy: "close-region-if-last",
    regionAffinity: "right",
  };
  const crashSaved = {
    ...baseLayout,
    surfaces: {
      ...baseLayout.surfaces,
      [survivingRight.id]: survivingRight,
    },
    regions: {
      ...baseLayout.regions,
      right: {
        ...baseLayout.regions.right,
        mode: "closed" as const,
        tree: null,
        activeSurfaceId: null,
        previousTree: {
          type: "leaf" as const,
          id: "leaf-right-restored",
          surfaceId: survivingRight.id,
          tabSurfaceIds: [survivingRight.id, "surface-dangling-after-crash"],
        },
        previousActiveSurfaceId: "surface-dangling-after-crash",
      },
    },
  };
  const restored = deserializeLayout(JSON.stringify(crashSaved));
  expect(restored).not.toBeNull();
  expect(restored!.regions.right.previousActiveSurfaceId).toBe(survivingRight.id);

  let portRef: ReturnType<typeof useLayoutPort> | null = null;
  function RightHost() {
    const port = useLayoutPort();
    portRef = port;
    const chrome = buildChromeContract({ layout: port.state });
    return (
      <RegionFrame
        header={chrome.header}
        region={port.state.regions.right}
        port={port}
        renderSurface={(surface, ctx) =>
          resolveSurface(surface, {
            active: surface.id === port.state.activeSurfaceId,
            contractContext: {
              frame: ctx.frame,
              header: ctx.header,
              regionId: ctx.regionId,
              safeAreaClassName: ctx.safeAreaClassName,
            },
          })
        }
      />
    );
  }

  const runtime = createTestRuntime();
  try {
    const view = render(
      <LensRuntimeProvider runtime={runtime}>
        <WorkbenchEngineProvider>
          <LayoutStoreProvider ephemeral initialLayout={restored!}>
            <RightHost />
          </LayoutStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    // Restore right side after crash, then rapidly open, move, close, and reopen extension tabs.
    act(() => {
      portRef!.restoreRegion("right");
    });
    expect(view.getByTestId(`pane-${survivingRight.id}`)).toBeTruthy();

    for (let i = 0; i < 12; i += 1) {
      let extId = "";
      act(() => startTransition(() => {
        extId = portRef!.openTab!(
          {
            kind: "extension",
            extensionId: "lens.projects",
            extensionSurfaceId: `right-tool-${i}`,
            title: `Right tool ${i}`,
          },
          { target: "rail" },
        )!;
      }));
      expect(extId).toBeTruthy();
      expect(view.queryByRole("alert")).toBeNull();

      // Move between right and main, then back to right, then close quickly.
      act(() => {
        portRef!.placeTab!(extId, { region: "main" });
      });
      act(() => {
        portRef!.placeTab!(extId, { region: "right" });
      });
      act(() => {
        portRef!.closeSurface(extId);
      });
      expect(view.queryByRole("alert")).toBeNull();
    }

    // Late async callbacks from already-closed panes must not throw.
    for (const cb of pendingCallbacks) {
      expect(() => cb()).not.toThrow();
    }
    expect(
      log.mock.calls.some((args) => String(args[0] ?? "").includes("[lens:region-crash]")),
    ).toBe(false);
  } finally {
    if (prevExt) registerSurface(prevExt);
    else unregisterSurface("extension");
    if (prevFiles) registerSurface(prevFiles);
    else unregisterSurface("files");
    log.mockRestore();
  }
});

it("isolates a broken right-side tab to that tab with Open again without breaking sibling tabs", () => {
  const prevExt = getSurfaceContribution("extension");
  const prevFiles = getSurfaceContribution("files");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let failExtension = true;

  registerSurface({
    kind: "extension",
    title: (s) => s.title,
    defaultRegion: "right",
    closePolicy: () => "close-region-if-last",
    render: ({ surface }) => {
      if (failExtension) throw new Error(`boom:${surface.id}`);
      return <div data-testid="recovered-ext">Recovered {surface.title}</div>;
    },
  });
  registerSurface({
    kind: "files",
    title: (s) => s.title,
    defaultRegion: "right",
    closePolicy: () => "close-region-if-last",
    render: () => <div data-testid="healthy-files">Healthy right tab</div>,
  });

  const expected = (event: ErrorEvent) => {
    if (String(event.error?.message ?? "").startsWith("boom:")) event.preventDefault();
  };
  window.addEventListener("error", expected);

  let portRef: ReturnType<typeof useLayoutPort> | null = null;
  function RightHost() {
    const port = useLayoutPort();
    portRef = port;
    const chrome = buildChromeContract({ layout: port.state });
    return (
      <RegionFrame
        header={chrome.header}
        region={port.state.regions.right}
        port={port}
        renderSurface={(surface, ctx) =>
          resolveSurface(surface, {
            active: surface.id === port.state.activeSurfaceId,
            contractContext: {
              frame: ctx.frame,
              header: ctx.header,
              regionId: ctx.regionId,
              safeAreaClassName: ctx.safeAreaClassName,
            },
          })
        }
      />
    );
  }

  const runtime = createTestRuntime();
  try {
    const view = render(
      <LensRuntimeProvider runtime={runtime}>
        <WorkbenchEngineProvider>
          <LayoutStoreProvider ephemeral>
            <RightHost />
          </LayoutStoreProvider>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );

    let filesId = "";
    let brokenId = "";
    act(() => {
      filesId = portRef!.openTab!({ kind: "files", title: "Files" }, { target: "rail" })!;
      brokenId = portRef!.openTab!(
        {
          kind: "extension",
          extensionId: "lens.projects",
          extensionSurfaceId: "faulty-tab",
          title: "Faulty tab",
        },
        { target: "rail" },
      )!;
    });

    // Only the broken tab shows the error message and Open again; Region right itself did not crash.
    expect(view.getByText("This panel ran into a problem.")).toBeTruthy();
    expect(view.getByRole("button", { name: "Open again" })).toBeTruthy();
    expect(
      log.mock.calls.some((args) => String(args[0] ?? "").includes("[lens:region-crash] Region right")),
    ).toBe(false);

    // Switching to the healthy sibling tab on the right side works immediately.
    act(() => {
      portRef!.focusSurface(filesId);
    });
    expect(view.getByTestId("healthy-files")).toBeTruthy();

    // Switching back and pressing Open again recovers only the broken tab.
    failExtension = false;
    act(() => {
      portRef!.focusSurface(brokenId);
    });
    fireEvent.click(view.getByRole("button", { name: "Open again" }));
    expect(view.getByTestId("recovered-ext")).toBeTruthy();
  } finally {
    window.removeEventListener("error", expected);
    if (prevExt) registerSurface(prevExt);
    else unregisterSurface("extension");
    if (prevFiles) registerSurface(prevFiles);
    else unregisterSurface("files");
    log.mockRestore();
  }
});

it("still throws Missing reconciled surface state when a live layout surface lacks a state record", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const expected = (event: ErrorEvent) => {
    if (String(event.error?.message ?? "").includes("Missing reconciled surface state")) {
      event.preventDefault();
    }
  };
  window.addEventListener("error", expected);

  function UnreconciledProbe() {
    const engine = useWorkbenchEngine();
    // Simulate a live surface in layout without reconciling its state record.
    const state = engine.stores.surfaceState.getState();
    if (!state.layout) {
      const layout = createDefaultLayout(createIdFactory());
      engine.stores.surfaceState.setState({
        layout: {
          ...layout,
          surfaces: {
            ...layout.surfaces,
            "live-unreconciled": {
              id: "live-unreconciled",
              kind: "extension",
              title: "Unreconciled",
              closePolicy: "close-region-if-last",
              regionAffinity: "right",
            },
          },
        },
      });
    }
    useSurfaceInstanceStateContract("live-unreconciled");
    return <output>ok</output>;
  }

  const runtime = createTestRuntime();
  try {
    const view = render(
      <LensRuntimeProvider runtime={runtime}>
        <WorkbenchEngineProvider>
          <RegionErrorBoundary label="Probe">
            <UnreconciledProbe />
          </RegionErrorBoundary>
        </WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );
    expect(view.getByText(/Missing reconciled surface state: live-unreconciled/)).toBeTruthy();
  } finally {
    window.removeEventListener("error", expected);
    log.mockRestore();
  }
});
