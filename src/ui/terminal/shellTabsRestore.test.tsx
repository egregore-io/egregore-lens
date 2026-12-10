// @vitest-environment jsdom
// T-910 story 3 (coordinator, after the s1+s2 restore burst): terminal tabs restored on start
// must not add a burst of their own. A pane mounts only its shown tab, so only a shown
// terminal tab attaches its PTY; the rest attach lazily when shown. No terminal tab touches
// the Python bridge (bridge invoke), and a restore never prepares a session Shell.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { deserializeLayout, serializeLayout } from "@/stores/workbench/layout/persistence";
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
import {
  bottomPaneLeaf,
  createDefaultLayout,
  createIdFactory,
  leafTabIds,
  openTab,
} from "@/ui/workbench/protocol";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { localShellOpenInput, mainShellOpenInput } from "./localShell";
import {
  createElectronTerminalProvider,
  LOCAL_ELECTRON_TERMINAL_PROVIDER_ID,
} from "./provider/electronTerminalProvider";
import { clearTerminalProvidersForTest, registerTerminalProvider } from "./provider/terminalProviderRegistry";
import { clearTerminalSessionsForTest } from "./terminalSessionRegistry";
import { TerminalPane } from "./TerminalPane";

vi.mock("./engine/wtermGhosttyAdapter", () => ({
  createWtermGhosttyAdapter: vi.fn(async (host: HTMLElement) => ({
    write(data: string | Uint8Array) {
      host.append(document.createTextNode(typeof data === "string" ? data : new TextDecoder().decode(data)));
    },
    resize: vi.fn(),
    resizeToFit: vi.fn(() => ({ cols: 80, rows: 24 })),
    focus: vi.fn(),
    dispose: vi.fn(),
    snapshotText: () => host.textContent ?? "",
  })),
}));

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 900, height: 600, top: 0, left: 0, right: 900, bottom: 600, x: 0, y: 0, toJSON() {},
  } as DOMRect);
});

afterEach(() => {
  cleanup();
  clearTerminalSessionsForTest();
  clearTerminalProvidersForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("restoring several terminal tabs attaches only the shown one, touches no Python bridge, and attaches the rest when shown", async () => {
  let attaches = 0;
  const bridge = {
    invoke: vi.fn(async () => undefined),
    terminalAttach: vi.fn(async (_input: { endpointId: string }) => ({ attachId: `pty-${++attaches}` })),
    terminalInput: vi.fn(async () => undefined),
    terminalResize: vi.fn(async () => undefined),
    terminalDetach: vi.fn(async () => undefined),
    terminalPrepareSessionShell: vi.fn(),
    on: vi.fn(() => () => {}),
  };
  vi.stubGlobal("lensElectron", bridge);
  registerTerminalProvider(LOCAL_ELECTRON_TERMINAL_PROVIDER_ID, createElectronTerminalProvider());

  // A saved layout with the Main shell and three folder shells in the bottom split.
  const ids = createIdFactory();
  let state = createDefaultLayout(ids);
  state = openTab(state, mainShellOpenInput("/repo"), ids).state;
  for (const folder of ["/a", "/b", "/c"]) {
    state = openTab(state, localShellOpenInput({ cwd: folder, title: `Shell ${folder}` }), ids).state;
  }
  const restored = deserializeLayout(serializeLayout(state))!;
  const bottom = bottomPaneLeaf(restored.regions.main.tree)!;
  expect(leafTabIds(bottom)).toHaveLength(4);

  let port!: ReturnType<typeof useLayoutPort>;
  function Workbench() {
    const layout = useLayoutPort();
    port = layout;
    return (
      <TiledLayout
        port={layout}
        renderSurface={(surface) =>
          surface.kind === "terminal" ? <TerminalPane pane={surfaceToPane(surface, true)} /> : <div />}
      />
    );
  }
  render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={restored}>
          <Workbench />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );

  await waitFor(() => expect(bridge.terminalAttach).toHaveBeenCalledTimes(1));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(bridge.terminalAttach).toHaveBeenCalledTimes(1);
  expect(bridge.invoke).not.toHaveBeenCalled();
  expect(bridge.terminalPrepareSessionShell).not.toHaveBeenCalled();
  const shownEndpoint = bridge.terminalAttach.mock.calls[0]![0].endpointId;

  // Showing another restored tab (what its tab's click does) attaches it then.
  const other = Object.values(port.state.surfaces)
    .find((surface) => surface.terminalBinding?.endpoint.endpointId === "local-shell:/a")!;
  act(() => port.focusSurface(other.id));
  await waitFor(() => expect(bridge.terminalAttach).toHaveBeenCalledTimes(2));
  expect(bridge.terminalAttach.mock.calls[1]![0].endpointId).toBe("local-shell:/a");
  expect(bridge.terminalAttach.mock.calls[1]![0].endpointId).not.toBe(shownEndpoint);
  expect(bridge.invoke).not.toHaveBeenCalled();
});
