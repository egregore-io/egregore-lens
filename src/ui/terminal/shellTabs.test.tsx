// @vitest-environment jsdom
// T-910 story 3: a terminal is a tab (main-v4). Each chat session has its own Shell tab
// ("Timber · Shell") and the window has one Main shell; they sit in the work area's bottom
// split with the Browser, through the ordinary tab open (one instance per thing: the
// terminal endpoint). This replaces the bottom Shell drawer, which showed one Shell at a
// time and swapped it to follow the selected chat.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import {
  bottomPaneLeaf,
  leafHoldingSurface,
  leafTabIds,
  mainPaneLeaf,
  surfaceIdsInTree,
} from "@/ui/workbench/protocol";
import { EXEMPT_PANE_TAB_OPEN } from "@/ui/workbench/contracts/conformanceGate";
import { localShellOpenInput, MAIN_SHELL_TITLE } from "./localShell";
import {
  canOpenShellTab,
  endShellTab,
  hasStartedOperatorShell,
  isShellTabOpen,
  isShellTabShowing,
  markOperatorSessionShellStarted,
  openMainShellTab,
  openSessionShellTab,
  sessionShellTitle,
} from "./shellTabs";

const key = (id: string) => encodeURIComponent(JSON.stringify(["native", id]));
const architect = key("timber");
const worker = key("bravo");

function mountLayout() {
  installLensRuntime(createTestRuntime());
  let port!: LayoutPort;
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

function started(layout: LayoutPort, sessionKey: string, title: string) {
  markOperatorSessionShellStarted(layout, { sessionKey });
  return openSessionShellTab(layout, { sessionKey, title });
}

function bottomTabs(layout: LayoutPort) {
  const leaf = bottomPaneLeaf(layout.state.regions.main.tree);
  return leaf ? leafTabIds(leaf).map((id) => layout.state.surfaces[id]?.title) : [];
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("story 3: Shell tabs", () => {
  it("names a session's Shell after its chat", () => {
    expect(sessionShellTitle("Timber")).toBe("Timber · Shell");
    expect(sessionShellTitle("  ")).toBe("Shell");
    expect(sessionShellTitle(undefined)).toBe("Shell");
  });

  it("opens a session's Shell as a tab in the work area's bottom split; opening it again jumps to that tab", () => {
    const port = mountLayout();
    const chat = port().state.regions.main.activeSurfaceId!;
    let first!: ReturnType<typeof openSessionShellTab>;
    act(() => { first = started(port(), architect, "Timber · Shell"); });
    expect(first).toEqual({ surfaceId: expect.any(String), endpointId: `local-session-shell:${architect}` });
    const tree = port().state.regions.main.tree;
    expect(leafHoldingSurface(tree, first!.surfaceId)?.id).toBe(bottomPaneLeaf(tree)?.id);
    expect(mainPaneLeaf(port().state)?.surfaceId).toBe(chat);
    expect(port().state.surfaces[first!.surfaceId]?.title).toBe("Timber · Shell");
    // The retired drawer is not used.
    expect(port().state.regions.bottom.mode).not.toBe("open");
    expect(surfaceIdsInTree(port().state.regions.bottom.tree)).toEqual([]);

    act(() => port().focusSurface(chat));
    let again!: ReturnType<typeof openSessionShellTab>;
    act(() => { again = openSessionShellTab(port(), { sessionKey: architect, title: "Timber · Shell" }); });
    expect(again).toEqual(first);
    expect(port().state.activeSurfaceId).toBe(first!.surfaceId);
    expect(bottomTabs(port())).toEqual(["Timber · Shell"]);
    expect(isShellTabOpen(port(), { sessionKey: architect })).toBe(true);
  });

  it("gives each session its own Shell tab; focusing another chat never hides or swaps one", () => {
    const port = mountLayout();
    const chat = port().state.regions.main.activeSurfaceId!;
    let a!: ReturnType<typeof openSessionShellTab>, b!: ReturnType<typeof openSessionShellTab>;
    act(() => {
      a = started(port(), architect, "Timber · Shell");
      b = started(port(), worker, "Bravo · Shell");
    });
    expect(a!.surfaceId).not.toBe(b!.surfaceId);
    expect(bottomTabs(port())).toEqual(["Timber · Shell", "Bravo · Shell"]);
    act(() => port().focusSurface(chat));
    expect(bottomTabs(port())).toEqual(["Timber · Shell", "Bravo · Shell"]);
    expect(port().state.surfaces[a!.surfaceId]?.terminalBinding?.endpoint.endpointId).toBe(`local-session-shell:${architect}`);
    expect(port().state.surfaces[b!.surfaceId]?.terminalBinding?.endpoint.endpointId).toBe(`local-session-shell:${worker}`);
  });

  it("has one Main shell, not tied to a session; opening it again from another folder jumps to it", () => {
    const port = mountLayout();
    let main!: ReturnType<typeof openMainShellTab>;
    act(() => { main = openMainShellTab(port(), { cwd: "/repo" }); });
    expect(main?.endpointId).toBe("local-shell");
    const surface = port().state.surfaces[main!.surfaceId]!;
    expect(surface.title).toBe(MAIN_SHELL_TITLE);
    expect(surface.terminalBinding?.endpoint.metadata).toEqual({ cwd: "/repo", operatorDrawer: true });
    act(() => { expect(openMainShellTab(port(), { cwd: "/elsewhere" })).toEqual(main); });
    expect(bottomTabs(port())).toEqual([MAIN_SHELL_TITLE]);
    expect(isShellTabOpen(port())).toBe(true);
  });

  // T-910 railfix (Owner, 2026-12-10): the Browser now defaults to the right rail, so it
  // joins the Shells' bottom strip only when named there (was: its default open).
  it("puts the session Shell, the Main shell and a Browser named to the bottom in one bottom strip (main-v4)", () => {
    const port = mountLayout();
    act(() => {
      started(port(), architect, "Timber · Shell");
      openMainShellTab(port(), { cwd: "/repo" });
      port().openTab!({ kind: "browser", title: "Browser" }, { target: "bottom" });
    });
    expect(bottomTabs(port())).toEqual(["Timber · Shell", MAIN_SHELL_TITLE, "Browser"]);
  });

  // r2/r2.1/r2.2: main shows its one thing; a plain open there replaces it or joins as a
  // marked tab-in. A Shell tab is a bottom-split open: it never touches main's pane.
  it("a Shell tab never replaces, joins or marks main's one thing", () => {
    const port = mountLayout();
    const chat = port().state.regions.main.activeSurfaceId!;
    act(() => {
      started(port(), architect, "Timber · Shell");
      openMainShellTab(port(), { cwd: "/repo" });
      started(port(), worker, "Bravo · Shell");
    });
    const main = mainPaneLeaf(port().state)!;
    expect(leafTabIds(main)).toEqual([chat]);
    expect(port().state.surfaces[chat]?.tabbedIn).not.toBe(true);
    expect(bottomTabs(port())).toEqual(["Timber · Shell", MAIN_SHELL_TITLE, "Bravo · Shell"]);
  });

  it("never opens an unstarted session's Shell, and an existing projection is not proof it started", () => {
    const port = mountLayout();
    const before = port().state;
    act(() => { expect(openSessionShellTab(port(), { sessionKey: worker })).toBeNull(); });
    expect(port().state).toBe(before);
    act(() => { port().openTab!(localShellOpenInput({ sessionKey: worker, operatorDrawer: true })); });
    expect(hasStartedOperatorShell(port(), worker)).toBe(false);
    expect(isShellTabOpen(port(), { sessionKey: worker })).toBe(false);
  });

  it("does not borrow a session started in another layout owner (window)", () => {
    const first = mountLayout();
    const second = mountLayout();
    act(() => { started(first(), architect, "Timber · Shell"); });
    act(() => { expect(openSessionShellTab(second(), { sessionKey: architect })).toBeNull(); });
    expect(hasStartedOperatorShell(second(), architect)).toBe(false);
    expect(bottomTabs(second())).toEqual([]);
  });

  it("closing the tab leaves the Shell started; reopening reattaches the same endpoint without a cwd", () => {
    const port = mountLayout();
    let tab!: ReturnType<typeof openSessionShellTab>;
    act(() => { tab = started(port(), architect, "Timber · Shell"); });
    act(() => port().closeSurface(tab!.surfaceId));
    expect(port().state.surfaces[tab!.surfaceId]).toBeUndefined();
    expect(hasStartedOperatorShell(port(), architect)).toBe(true);
    let reopened!: ReturnType<typeof openSessionShellTab>;
    act(() => { reopened = openSessionShellTab(port(), { sessionKey: architect, title: "Timber · Shell" }); });
    expect(reopened?.endpointId).toBe(tab!.endpointId);
    expect(port().state.surfaces[reopened!.surfaceId]?.terminalBinding?.endpoint.metadata).toEqual({ operatorDrawer: true });
  });

  it("moving the Shell tab to another pane keeps its surface and endpoint (so its PTY attachment)", () => {
    const port = mountLayout();
    let tab!: ReturnType<typeof openSessionShellTab>;
    act(() => { tab = started(port(), architect, "Timber · Shell"); });
    const top = mainPaneLeaf(port().state)!;
    act(() => port().moveTab!(tab!.surfaceId, { kind: "tab", leafId: top.id }));
    const moved = port().state.surfaces[tab!.surfaceId];
    expect(moved?.terminalBinding?.endpoint.endpointId).toBe(tab!.endpointId);
    expect(leafHoldingSurface(port().state.regions.main.tree, tab!.surfaceId)?.id).toBe(top.id);
    act(() => { expect(openSessionShellTab(port(), { sessionKey: architect })).toEqual(tab); });
  });

  it("does not open over a work-area takeover", () => {
    const port = mountLayout();
    act(() => {
      port().replaceRegionSurface("main", {
        kind: "extension", extensionId: "lens.other", extensionSurfaceId: "takeover",
        surfaceId: "extension:lens.other:takeover:main", title: "Takeover",
        regionAffinity: "main", regionClaim: "exclusive",
        exit: { kind: "close-surface", surfaceId: "extension:lens.other:takeover:main" },
        navProvenance: EXEMPT_PANE_TAB_OPEN,
      } as never);
    });
    const before = port().state;
    expect(canOpenShellTab(before)).toBe(false);
    act(() => { expect(openMainShellTab(port(), { cwd: "/repo" })).toBeNull(); });
    expect(port().state).toBe(before);
  });

  // Carried from the retired drawer test (operatorShellDrawer.t975): Coding Mode's own
  // exclusive bottom Shell is never taken over or replaced.
  it("leaves Coding Mode's exclusive bottom Shell alone", () => {
    const port = mountLayout();
    let coding = "";
    act(() => {
      coding = port().openSurface({
        kind: "shell", title: "Coding Terminal", regionAffinity: "bottom", regionClaim: "exclusive",
        exit: { kind: "deactivate-view", viewId: "coding" },
      });
    });
    let tab!: ReturnType<typeof openSessionShellTab>;
    act(() => { tab = started(port(), architect, "Timber · Shell"); });
    expect(tab).not.toBeNull();
    expect(port().state.surfaces[coding]?.kind).toBe("shell");
    expect(surfaceIdsInTree(port().state.regions.bottom.tree ?? port().state.regions.bottom.previousTree ?? null))
      .toEqual([coding]);
  });

  it("a Shell tab is showing only while it is the focused, shown tab", () => {
    const port = mountLayout();
    const chat = port().state.regions.main.activeSurfaceId!;
    let tab!: ReturnType<typeof openSessionShellTab>;
    act(() => { tab = started(port(), architect, "Timber · Shell"); });
    expect(isShellTabShowing(port().state, tab!.surfaceId)).toBe(true);
    act(() => port().focusSurface(chat));
    expect(isShellTabShowing(port().state, tab!.surfaceId)).toBe(false);
    act(() => { openMainShellTab(port(), { cwd: "/repo" }); });
    expect(isShellTabShowing(port().state, tab!.surfaceId)).toBe(false);
  });

  it("End shell stops the PTY in Lens main, then closes its tab", async () => {
    const port = mountLayout();
    const terminalClose = vi.fn(async () => undefined);
    vi.stubGlobal("lensElectron", { terminalClose });
    let tab!: ReturnType<typeof openSessionShellTab>;
    act(() => { tab = started(port(), architect, "Timber · Shell"); });
    await act(async () => { await endShellTab(port(), tab!.surfaceId); });
    expect(terminalClose).toHaveBeenCalledExactlyOnceWith(`local-session-shell:${architect}`);
    expect(port().state.surfaces[tab!.surfaceId]).toBeUndefined();
  });
});
