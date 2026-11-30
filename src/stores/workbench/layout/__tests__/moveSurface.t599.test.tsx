// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import {
  LAYOUT_MAIN_SURFACE_FOCUSED_EVENT,
  LayoutStoreProvider,
  setActiveViewSlotLocks,
  useLayoutPort,
} from "@/stores/workbench/layout";
import { surfaceFrameActions } from "@/ui/workbench/frame/surfaceFrameActions";
import { surfaceFramePolicyFor } from "@/ui/workbench/frame/surfaceFrameLayout";
import { defaultExit, markNavDriven, surfaceIdsInTree } from "@/ui/workbench/protocol";

vi.mock("@/runtime", async (importActual) => {
  const actual = await importActual<typeof import("@/runtime")>();
  return {
    ...actual,
    useLensRuntime: () => ({}),
  };
});

function mountLayoutStore() {
  let latest!: LayoutPort;
  function Probe() {
    latest = useLayoutPort();
    return null;
  }
  const view = render(
    <WorkbenchEngineProvider>
      <LayoutStoreProvider ephemeral>
        <Probe />
      </LayoutStoreProvider>
    </WorkbenchEngineProvider>,
  );
  return {
    view,
    port: () => latest,
  };
}

afterEach(() => {
  setActiveViewSlotLocks({});
});

describe("T-599 Move to right rail admission, expand restoration, and navigation reconciliation", () => {
  it("disables Move to right rail and refuses moving Settings or into a locked-closed / exclusive right rail", () => {
    const { port } = mountLayoutStore();
    let settingsId = "";
    act(() => {
      settingsId = port().openSurface({
        kind: "settings",
        title: "Settings",
        regionAffinity: "main",
        closePolicy: "close-leaf",
        regionClaim: "exclusive",
        exit: defaultExit({ claimKind: "takeover-owned-rail", viewId: "settings" }),
        navProvenance: markNavDriven("to"),
      });
      setActiveViewSlotLocks({
        left: { mode: "locked-open" },
        right: { mode: "locked-closed" },
      });
    });

    const settings = port().state.surfaces[settingsId]!;
    const actions = surfaceFrameActions(
      surfaceFramePolicyFor({ port: port(), surface: settings, placement: "main", decl: null }),
    );
    const moveRight = actions.find((a) => a.id === "move-to-right")!;
    expect(moveRight.enabled).toBe(false);
    expect(moveRight.reason).toBeTruthy();

    // Direct store call must refuse before detaching Settings from main.
    const beforeMainIds = surfaceIdsInTree(port().state.regions.main.tree);
    act(() => {
      port().moveSurface(settingsId, "right");
    });
    expect(surfaceIdsInTree(port().state.regions.main.tree)).toEqual(beforeMainIds);
    expect(port().state.regions.main.activeSurfaceId).toBe(settingsId);
    expect(port().state.regions.right.mode).toBe("closed");

    // Non-exclusive pane also cannot move into a locked-closed right rail.
    let filesId = "";
    act(() => {
      setActiveViewSlotLocks({});
      port().closeSurface(settingsId);
      filesId = port().openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
        closePolicy: "close-leaf",
      });
      port().moveSurface(filesId, "main");
      setActiveViewSlotLocks({
        right: { mode: "locked-closed" },
      });
    });
    const files = port().state.surfaces[filesId]!;
    const filesMoveRight = surfaceFrameActions(
      surfaceFramePolicyFor({ port: port(), surface: files, placement: "main", decl: null }),
    ).find((a) => a.id === "move-to-right")!;
    expect(filesMoveRight.enabled).toBe(false);
    expect(filesMoveRight.reason).toContain("closed");
    act(() => {
      port().maximizeSurface(filesId);
    });
    expect(port().state.maximized?.surfaceId).toBe(filesId);
    // Refused move must NOT disturb maximized state.
    act(() => {
      port().moveSurface(filesId, "right");
    });
    expect(port().state.maximized?.surfaceId).toBe(filesId);
    expect(port().state.surfaces[filesId]?.regionAffinity).toBe("main");

    // Unlocked right rail containing an exclusive occupant also disables and refuses Move to right rail.
    act(() => {
      setActiveViewSlotLocks({});
      port().openSurface({
        kind: "page",
        title: "Exclusive Right",
        regionAffinity: "right",
        closePolicy: "close-leaf",
        regionClaim: "exclusive",
        exit: defaultExit({ claimKind: "takeover-view", viewId: "exclusive-right" }),
      });
    });
    const moveIntoExclusive = surfaceFrameActions(
      surfaceFramePolicyFor({
        port: port(),
        surface: port().state.surfaces[filesId]!,
        placement: "main",
        decl: null,
      }),
    ).find((a) => a.id === "move-to-right")!;
    expect(moveIntoExclusive.enabled).toBe(false);
    expect(moveIntoExclusive.reason).toContain("exclusive");
    act(() => {
      port().moveSurface(filesId, "right");
    });
    expect(port().state.surfaces[filesId]?.regionAffinity).toBe("main");
  });

  it("restores an expanded pane when it successfully moves to the right rail", () => {
    const { port } = mountLayoutStore();
    let filesId = "";
    act(() => {
      filesId = port().openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
        closePolicy: "close-leaf",
      });
      port().moveSurface(filesId, "main");
      port().maximizeSurface(filesId);
    });
    expect(port().state.maximized?.surfaceId).toBe(filesId);

    act(() => {
      port().moveSurface(filesId, "right");
    });

    expect(port().state.maximized).toBeNull();
    expect(port().state.surfaces[filesId]?.regionAffinity).toBe("right");
    expect(port().state.regions.right.mode).toBe("open");
    expect(port().state.regions.right.activeSurfaceId).toBe(filesId);
  });

  it("publishes LAYOUT_MAIN_SURFACE_FOCUSED_EVENT for the surviving center pane when the active center tab moves to right rail", () => {
    const { port } = mountLayoutStore();
    const initialMainId = port().state.regions.main.activeSurfaceId!;
    let filesId = "";
    act(() => {
      filesId = port().openSurface({
        kind: "files",
        title: "Files",
        regionAffinity: "right",
        closePolicy: "close-leaf",
      });
      port().moveSurface(filesId, "main");
    });
    expect(port().state.regions.main.activeSurfaceId).toBe(filesId);

    const focusedEvents: string[] = [];
    const onFocused = (event: Event) => {
      const detail = (event as CustomEvent<{ surfaceId?: string }>).detail;
      if (detail?.surfaceId) focusedEvents.push(detail.surfaceId);
    };
    window.addEventListener(LAYOUT_MAIN_SURFACE_FOCUSED_EVENT, onFocused);
    try {
      act(() => {
        port().moveSurface(filesId, "right");
      });
    } finally {
      window.removeEventListener(LAYOUT_MAIN_SURFACE_FOCUSED_EVENT, onFocused);
    }

    expect(port().state.regions.main.activeSurfaceId).toBe(initialMainId);
    expect(focusedEvents).toEqual([initialMainId]);
  });

  it("declares detachable: true on terminalPaneContribution so splitting a Terminal pane does not fail conformance", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("src/ui/terminal/register.tsx", "utf8");
    expect(source).toMatch(/headerInset:\s*"offset"/);
    expect(source).toMatch(/detachable:\s*true/);
  });
});
