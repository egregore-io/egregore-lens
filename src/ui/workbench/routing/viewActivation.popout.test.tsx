// @vitest-environment jsdom
// Opening or restoring a pop-out window while the main window holds a takeover
// view (such as Coding Mode) must never read or delete the main window's saved
// restore snapshot.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, installLensRuntime, LensRuntimeProvider, type LensRuntimeContract } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { forgetWindowLayout } from "@/stores/workbench/windows/osWindows";
import {
  activeWorkbenchViewIdFromSnapshot,
  requestWorkbenchViewActivation,
  requestWorkbenchViewDeactivation,
  resetViewRestoreSnapshotsForTests,
  useWorkbenchViewActivationEvents,
} from "@/ui/workbench/routing/viewActivation";
import { windowViewRestoreStorageKey } from "@/stores/workbench/windows/osWindows";
import { registerDefaultWorkbenchViews } from "@/ui/workbench/views/register";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";

const MAIN_RESTORE_KEY = "lens.view-restore.v1";
const POPOUT_ID = "popout-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const WORKSPACE_TITLE = "Operator main workspace";

let testRuntime: LensRuntimeContract;

function mountWindow(windowId: string, search: string) {
  window.history.replaceState({}, "", search);
  let port!: ReturnType<typeof useLayoutPort>;
  function Harness() {
    useWorkbenchViewActivationEvents();
    port = useLayoutPort();
    return null;
  }
  const view = render(
    <LensRuntimeProvider runtime={testRuntime}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>
            <LayoutStoreProvider windowId={windowId}>
              <Harness />
            </LayoutStoreProvider>
          </SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  return {
    port: () => port,
    unmount: () => view.unmount(),
  };
}

function mainSurfaceTitle(port: ReturnType<typeof useLayoutPort>): string | undefined {
  const state = port.getState ? port.getState() : port.state;
  return state.surfaces[state.regions.main.activeSurfaceId ?? ""]?.title;
}

beforeEach(() => {
  window.history.replaceState({}, "", "/");
  window.localStorage.clear();
  resetViewRestoreSnapshotsForTests();
  registerDefaultWorkbenchViews();
  testRuntime = createTestRuntime({});
  installLensRuntime(testRuntime);
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  resetViewRestoreSnapshotsForTests();
  window.history.replaceState({}, "", "/");
  window.localStorage.clear();
});

describe("per-window takeover restore snapshot isolation", () => {
  it("mounting a pop-out while main holds Coding Mode preserves main's restore snapshot and workspace", () => {
    const main = mountWindow("main", "/");
    act(() => {
      main.port().replaceRegionSurface("main", {
        kind: "chat",
        title: WORKSPACE_TITLE,
        regionAffinity: "main",
        navProvenance: markNavDriven("reconcile"),
      });
    });
    expect(mainSurfaceTitle(main.port())).toBe(WORKSPACE_TITLE);

    // Main opens Coding Mode takeover -> writes its displaced workspace snapshot.
    act(() => requestWorkbenchViewActivation("coding"));
    expect(mainSurfaceTitle(main.port())).not.toBe(WORKSPACE_TITLE);
    const savedBeforePopout = window.localStorage.getItem(MAIN_RESTORE_KEY);
    expect(savedBeforePopout).toBeTruthy();

    // Flush main's Coding Mode layout to storage before simulating a pop-out boot.
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    // Simulate a separate pop-out OS window booting with its own clean layout while
    // main still shows Coding Mode (sharing localStorage on the same origin).
    main.unmount();
    resetViewRestoreSnapshotsForTests();
    const popout = mountWindow(POPOUT_ID, `/?lensWindow=${POPOUT_ID}`);

    // The pop-out must not delete main's persisted restore snapshot.
    expect(window.localStorage.getItem(MAIN_RESTORE_KEY)).toBe(savedBeforePopout);

    // Forgetting the pop-out removes only its own scoped key, leaving main untouched.
    window.localStorage.setItem(
      windowViewRestoreStorageKey(POPOUT_ID),
      JSON.stringify({ viewId: "coding", layout: "{}", leftPaneContributions: [] }),
    );
    forgetWindowLayout(POPOUT_ID);
    expect(window.localStorage.getItem(windowViewRestoreStorageKey(POPOUT_ID))).toBeNull();
    expect(window.localStorage.getItem(MAIN_RESTORE_KEY)).toBe(savedBeforePopout);
    popout.unmount();

    // Main exits Coding Mode -> must restore its original workspace, not a blank chat.
    resetViewRestoreSnapshotsForTests();
    const mainReloaded = mountWindow("main", "/");
    expect(activeWorkbenchViewIdFromSnapshot()).toBe("coding");
    act(() => requestWorkbenchViewDeactivation("coding"));
    expect(mainSurfaceTitle(mainReloaded.port())).toBe(WORKSPACE_TITLE);
    expect(window.localStorage.getItem(MAIN_RESTORE_KEY)).toBeNull();
  });

  it("pop-out window does not report main's takeover view as active on itself", () => {
    window.localStorage.setItem(
      MAIN_RESTORE_KEY,
      JSON.stringify({ viewId: "coding", layout: "{}", leftPaneContributions: [] }),
    );
    window.history.replaceState({}, "", `/?lensWindow=${POPOUT_ID}`);
    expect(activeWorkbenchViewIdFromSnapshot()).toBeNull();

    window.history.replaceState({}, "", "/");
    expect(activeWorkbenchViewIdFromSnapshot()).toBe("coding");
  });

  it("caches a verified boot snapshot in session memory when storage reads fail later", () => {
    const main = mountWindow("main", "/");
    act(() => {
      main.port().replaceRegionSurface("main", {
        kind: "chat",
        title: WORKSPACE_TITLE,
        regionAffinity: "main",
        navProvenance: markNavDriven("reconcile"),
      });
    });
    act(() => requestWorkbenchViewActivation("coding"));
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    main.unmount();

    // Fresh reload of main while Coding Mode is still active in the persisted layout.
    resetViewRestoreSnapshotsForTests();
    const reloaded = mountWindow("main", "/");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Access is denied.", "SecurityError");
    });
    expect(activeWorkbenchViewIdFromSnapshot()).toBe("coding");
    act(() => requestWorkbenchViewDeactivation("coding"));
    expect(mainSurfaceTitle(reloaded.port())).toBe(WORKSPACE_TITLE);
  });
});
