// @vitest-environment jsdom
// leaving a takeover view must restore the displaced workspace even
// when localStorage refuses reads, refuses writes (quota) or holds a stale
// snapshot from an earlier takeover.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, installLensRuntime, LensRuntimeProvider, type LensRuntimeContract } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { getActiveViewSlotLocks, LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { surfaceIdsInTree } from "@/ui/workbench/protocol";
import {
  activeWorkbenchViewIdFromSnapshot,
  requestWorkbenchViewActivation,
  requestWorkbenchViewDeactivation,
  useWorkbenchViewActivationEvents,
} from "@/ui/workbench/routing/viewActivation";
import { registerDefaultWorkbenchViews } from "@/ui/workbench/views/register";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";

const RESTORE_KEY = "lens.view-restore.v1";
const WORKSPACE_TITLE = "Operator workspace";

let testRuntime: LensRuntimeContract;
let port: ReturnType<typeof useLayoutPort>;

function Harness() {
  useWorkbenchViewActivationEvents();
  port = useLayoutPort();
  return null;
}

function mount() {
  render(
    <LensRuntimeProvider runtime={testRuntime}><WorkbenchEngineProvider><WindowStoreProvider><SessionStoreProvider><LayoutStoreProvider ephemeral>
      <Harness />
    </LayoutStoreProvider></SessionStoreProvider></WindowStoreProvider></WorkbenchEngineProvider></LensRuntimeProvider>,
  );
}

function mainTitle(): string | undefined {
  const state = port.getState ? port.getState() : port.state;
  return state.surfaces[state.regions.main.activeSurfaceId ?? ""]?.title;
}

function setMainTitle(title: string) {
  act(() => {
    port.replaceRegionSurface("main", {
      kind: "chat",
      title,
      regionAffinity: "main",
      navProvenance: markNavDriven("reconcile"),
    });
  });
  expect(mainTitle()).toBe(title);
}

function activate(viewId = "settings") {
  act(() => requestWorkbenchViewActivation(viewId));
}

function deactivate(viewId = "settings") {
  act(() => requestWorkbenchViewDeactivation(viewId));
}

function quotaError() {
  return new DOMException("The quota has been exceeded.", "QuotaExceededError");
}

beforeEach(() => {
  localStorage.clear();
  registerDefaultWorkbenchViews();
  testRuntime = createTestRuntime({});
  installLensRuntime(testRuntime);
});

afterEach(() => {
  // Leave no takeover up so the next test starts from a normal workspace.
  vi.restoreAllMocks();
  if (port && activeWorkbenchViewIdFromSnapshot()) {
    deactivate(activeWorkbenchViewIdFromSnapshot()!);
  }
  cleanup();
  localStorage.clear();
});

describe("takeover restore when storage fails", () => {
  // Must run first: a fresh module (new launch) has no session snapshot yet,
  // so the takeover marker still comes from storage across launches.
  it("a fresh launch still reads the persisted takeover marker", () => {
    localStorage.setItem(
      RESTORE_KEY,
      JSON.stringify({ viewId: "settings", layout: "{}", leftPaneContributions: [] }),
    );
    expect(activeWorkbenchViewIdFromSnapshot()).toBe("settings");
    localStorage.clear();
  });

  it("baseline: healthy storage restores the displaced workspace", () => {
    mount();
    setMainTitle(WORKSPACE_TITLE);
    activate();
    expect(mainTitle()).not.toBe(WORKSPACE_TITLE);
    expect(activeWorkbenchViewIdFromSnapshot()).toBe("settings");
    deactivate();
    expect(mainTitle()).toBe(WORKSPACE_TITLE);
    expect(localStorage.getItem(RESTORE_KEY)).toBeNull();
  });

  it("restores the workspace when every storage read is denied", () => {
    mount();
    setMainTitle(WORKSPACE_TITLE);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Access is denied.", "SecurityError");
    });
    activate();
    expect.soft(activeWorkbenchViewIdFromSnapshot()).toBe("settings");
    deactivate();
    expect(mainTitle()).toBe(WORKSPACE_TITLE);
    expect(activeWorkbenchViewIdFromSnapshot()).toBeNull();
  });

  it("restores the workspace when the snapshot write hits the quota", () => {
    mount();
    setMainTitle(WORKSPACE_TITLE);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw quotaError();
    });
    activate();
    expect(localStorage.getItem(RESTORE_KEY)).toBeNull();
    // Escape and the shell decide "is a takeover up?" from this.
    expect.soft(activeWorkbenchViewIdFromSnapshot()).toBe("settings");
    deactivate();
    expect(mainTitle()).toBe(WORKSPACE_TITLE);
  });

  it("prefers the newest in-session snapshot over a stale stored one", () => {
    mount();
    // First takeover persists normally, then the clear on exit is refused,
    // so its snapshot (main = "Old workspace") stays in storage.
    setMainTitle("Old workspace");
    activate();
    const removeSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("Access is denied.", "SecurityError");
    });
    deactivate();
    expect(mainTitle()).toBe("Old workspace");
    expect(localStorage.getItem(RESTORE_KEY)).not.toBeNull();
    removeSpy.mockRestore();

    // The operator moves on; the next takeover's write hits the quota.
    setMainTitle(WORKSPACE_TITLE);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw quotaError();
    });
    activate();
    deactivate();
    expect(mainTitle()).toBe(WORKSPACE_TITLE);
  });

  it("switching directly from Coding Mode to Settings keeps the original workspace snapshot and updates viewId", () => {
    mount();
    setMainTitle(WORKSPACE_TITLE);
    activate("coding");
    expect(activeWorkbenchViewIdFromSnapshot()).toBe("coding");

    activate("settings");
    expect(activeWorkbenchViewIdFromSnapshot()).toBe("settings");
    const stored = JSON.parse(localStorage.getItem(RESTORE_KEY) ?? "null") as { viewId?: string; layout?: string } | null;
    expect(stored?.viewId).toBe("settings");
    expect(stored?.layout).toContain(WORKSPACE_TITLE);

    deactivate("settings");
    expect(mainTitle()).toBe(WORKSPACE_TITLE);
    expect(activeWorkbenchViewIdFromSnapshot()).toBeNull();
  });

  const tabs = () => {
    const state = port.getState ? port.getState() : port.state;
    return surfaceIdsInTree(state.regions.main.tree).map((id) => state.surfaces[id]?.title);
  };
  const openChat = (title: string, session: string, asTab = false) => act(() => {
    port.openTab!({ kind: "chat", title, sessionId: session, regionAffinity: "main", navProvenance: markNavDriven("to") }, { asTab });
  });

  it("gives the tabs back when a chat is opened over the view, with that chat in front", () => {
    mount();
    setMainTitle(WORKSPACE_TITLE);
    openChat("First chat", "one", true);
    openChat("Second chat", "two", true);
    const before = tabs();
    activate();
    expect(mainTitle()).not.toBe("Second chat");
    openChat("First chat", "one");
    expect(tabs()).toEqual(before);
    expect(mainTitle()).toBe("First chat");
    expect(activeWorkbenchViewIdFromSnapshot()).toBeNull();
    expect(getActiveViewSlotLocks()).toEqual({});
  });
});
